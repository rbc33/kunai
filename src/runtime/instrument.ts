// Adds probes to JavaScript for logpoints and coverage. Loaded only while one of them is in use.
import { decodedMappings, FlattenMap, GREATEST_LOWER_BOUND, LEAST_UPPER_BOUND, originalPositionFor, TraceMap } from '@jridgewell/trace-mapping'
import { encode } from '@jridgewell/sourcemap-codec'
import { parse, parseExpressionAt, type Node } from 'acorn'
import fs from 'node:fs'
import path from 'node:path'
import type { Point, ProbeTable } from '../protocol'
import { Resolver } from '../resolver'
import { messageParts, probesAt, special } from './probes'

type Any = any

const MAX_SIZE = 3 * 1024 * 1024
/** Functions given to these run somewhere else, such as a page of Puppeteer, where the probes do not exist. */
const ELSEWHERE = /^(evaluate|evaluateHandle|evaluateAll|evaluateOnNewDocument|\$eval|\$\$eval|waitForFunction|addInitScript|executeScript|executeAsyncScript|pageFunction)$/
const FOREIGN = /^(worklet|use workflow|use step)$/
const MARK = '/*kunai*/'

export interface Input {
  code: string
  /** The path of the code: a file, or the URL of a dev server. */
  name: string
  cwd: string
  points: Record<string, Point[]>
}

interface Place {
  file: string
  line: number
}

const short = (s: string) => {
  const line = s.replace(/\s+/g, ' ').trim()
  return line.length > 40 ? line.slice(0, 39) + '…' : line
}

function hash(s: string): string {
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0
  return h.toString(36)
}

function patternNames(node: Any, out: string[] = []): string[] {
  if (!node) return out
  if (node.type === 'Identifier') out.push(node.name)
  else if (node.type === 'ObjectPattern') for (const p of node.properties) patternNames(p.type === 'RestElement' ? p.argument : p.value, out)
  else if (node.type === 'ArrayPattern') for (const e of node.elements) patternNames(e, out)
  else if (node.type === 'AssignmentPattern') patternNames(node.left, out)
  else if (node.type === 'RestElement') patternNames(node.argument, out)
  return out
}

const isFunction = (n: Any) => n && (n.type === 'ArrowFunctionExpression' || n.type === 'FunctionExpression' || n.type === 'FunctionDeclaration')

export class Instrumenter {
  private readonly resolver: Resolver
  private readonly cache = new Map<string, string>()

  constructor(folders: string[]) {
    this.resolver = new Resolver(folders)
  }

  /** The code with probes, or undefined to leave it as it is. */
  run(input: Input): string | undefined {
    const { code, name } = input
    if (!code || code.length > MAX_SIZE || code.includes(MARK)) return undefined
    const key = `${name}\n${hash(code)}\n${JSON.stringify(input.points)}`
    const known = this.cache.get(key)
    if (known !== undefined) return known || undefined
    let result: string | undefined
    try {
      result = this.transform(input)
    } catch {}
    this.cache.set(key, result ?? '')
    if (this.cache.size > 500) this.cache.delete(this.cache.keys().next().value!)
    return result
  }

  private transform({ code, name, cwd, points }: Input): string | undefined {
    const isUrl = /^https?:/.test(name)
    const { map, start, base } = readMap(code, name)
    const own = isUrl ? this.resolver.sourceFile(new URL(name).pathname, '', cwd) : this.resolver.sourceFile(name, '', cwd)
    if (!map && !own) return undefined
    const sources = new Map<string, string | undefined>()
    const lineStarts = [0]
    for (let i = code.indexOf('\n'); i >= 0; i = code.indexOf('\n', i + 1)) lineStarts.push(i + 1)
    // Minified code has no lines to show anything on, unless a map gives them back.
    if (!map && code.length / lineStarts.length > 400) return undefined
    const lineOf = (offset: number): number => {
      let low = 0, high = lineStarts.length - 1
      while (low < high) {
        const middle = (low + high + 1) >> 1
        if (lineStarts[middle] <= offset) low = middle
        else high = middle - 1
      }
      return low
    }
    const place = (offset: number, bias: typeof GREATEST_LOWER_BOUND | typeof LEAST_UPPER_BOUND = GREATEST_LOWER_BOUND): Place | undefined => {
      const line = lineOf(offset)
      if (!map) return { file: own!, line: line + 1 }
      const found = originalPositionFor(map, { line: line + 1, column: offset - lineStarts[line], bias })
      if (!found.source) return undefined
      if (!sources.has(found.source)) sources.set(found.source, this.resolver.sourceFile(found.source, base, cwd))
      const file = sources.get(found.source)
      return file ? { file, line: found.line } : undefined
    }

    const options = { ecmaVersion: 'latest', allowHashBang: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true } as const
    let ast: Any
    try {
      ast = parse(code, { ...options, sourceType: 'module' })
    } catch {
      ast = parse(code, { ...options, sourceType: 'script' })
    }

    const id = '$k' + hash(name)
    const table: ProbeTable = { f: [], l: [], t: {}, g: [] }
    // Text to insert. At one place, what closes comes before what opens.
    const opens = new Map<number, string>()
    const closes = new Map<number, string>()
    const open = (at: number, s: string) => opens.set(at, (opens.get(at) ?? '') + s)
    const close = (at: number, s: string) => closes.set(at, (closes.get(at) ?? '') + s)
    /** Where a probe can evaluate the user's own expressions. */
    const customAt = new Map<number, { offset: number; closing: boolean }>()

    const fileIndex = (file: string): number => {
      const i = table.f.indexOf(file)
      return i >= 0 ? i : table.f.push(file) - 1
    }
    const probe = (node: Any, label = ''): number => {
      const from = place(node.start) ?? place(node.start, LEAST_UPPER_BOUND)
      if (!from) return -1
      const to = place(Math.max(node.start, node.end - 1))
      const i = table.l.push([fileIndex(from.file), from.line, to && to.file === from.file ? Math.max(from.line, to.line) : from.line]) - 1
      if (label) table.t[i] = label
      return i
    }
    /** Shows the value of an expression without changing it. */
    const watch = (i: number, node: Any) => {
      if (i < 0) return
      open(node.start, `${id}e(${i},(`)
      close(node.end, '))')
    }
    const names = (list: string[]) => `{${[...new Set(list)].join(',')}}`

    const group = (node: Any, from: number) => {
      const to = table.l.length
      const a = place(node.start) ?? place(node.start, LEAST_UPPER_BOUND), b = place(node.end - 1)
      if (to > from && a && b && a.file === b.file) table.g.push([fileIndex(a.file), a.line, b.line, from, to])
    }

    const visitFunction = (node: Any, name = '') => {
      const from = table.l.length
      if (node.body.type === 'BlockStatement') {
        const directives = node.body.body.filter((s: Any) => s.directive)
        if (directives.some((d: Any) => FOREIGN.test(d.directive))) return
        const i = probe({ start: node.start, end: node.start + 1 }, node.id?.name || name ? `${node.id?.name || name}()` : 'called')
        const at = directives.length ? directives[directives.length - 1].end : node.body.start + 1
        if (i >= 0) {
          const params = names(node.params.flatMap((p: Any) => patternNames(p)))
          close(at, `;${id}(${i});if(${id}o(${i}))${id}v(${i},${params});`)
          customAt.set(i, { offset: at, closing: true })
        }
        for (const p of node.params) visit(p)
        visitList(node.body.body)
      } else {
        for (const p of node.params) visit(p)
        const i = probe(node.body)
        if (i >= 0) {
          table.t[i] = 'returns'
          open(node.body.start, `${id}r(${i},(`)
          close(node.body.end, '))')
        }
        visit(node.body)
      }
      group(node, from)
    }

    /** A statement that is the whole body of an if or a loop. */
    const visitBody = (node: Any) => {
      if (!node) return
      if (node.type === 'BlockStatement') return visitList(node.body)
      if (/Declaration$|^LabeledStatement$|^EmptyStatement$/.test(node.type)) return visit(node)
      open(node.start, '{')
      visitStatement(node)
      close(node.end, '}')
    }

    const visitList = (list: Any[]) => {
      for (const s of list) {
        if (s.directive) continue
        visitStatement(s)
      }
    }

    const visitStatement = (node: Any) => {
      switch (node.type) {
        case 'EmptyStatement':
        case 'ImportDeclaration':
        case 'ExportAllDeclaration':
          return
        case 'BlockStatement':
          return visitList(node.body)
        case 'FunctionDeclaration':
          return visitFunction(node)
        case 'ExportDefaultDeclaration': {
          const d = node.declaration
          if (isFunction(d) && d.type === 'FunctionDeclaration') return visitFunction(d, 'default')
          return visit(d)
        }
        case 'ExportNamedDeclaration':
          if (!node.declaration) return
          if (node.declaration.type === 'FunctionDeclaration') return visitFunction(node.declaration)
          break
      }
      const i = probe(node)
      const count = (offset = node.start) => {
        if (i >= 0) open(offset, `${id}(${i});`)
      }
      const inner = node.type === 'ExportNamedDeclaration' ? node.declaration : node
      count()
      if (i >= 0) customAt.set(i, { offset: node.start, closing: false })
      const label = (s: string) => {
        if (i >= 0) table.t[i] = s
      }
      /** The variables of a loop, at the start of each turn. */
      const turn = (list: string[]) => {
        if (i >= 0 && list.length && inner.body.type === 'BlockStatement') close(inner.body.start + 1, `if(${id}o(${i}))${id}v(${i},${names(list)});`)
      }

      switch (inner.type) {
        case 'VariableDeclaration': {
          for (const d of inner.declarations) {
            visit(d.id)
            if (isFunction(d.init)) visitFunction(d.init, d.id.name)
            else visit(d.init)
          }
          const list = inner.declarations.filter((d: Any) => d.init && !isFunction(d.init)).flatMap((d: Any) => patternNames(d.id))
          if (i >= 0 && list.length) close(node.end, `;if(${id}o(${i}))${id}v(${i},${names(list)});`)
          if (i >= 0) customAt.set(i, { offset: node.end, closing: true })
          return
        }
        case 'ExpressionStatement': {
          const e = inner.expression
          const text = code.slice(e.start, e.end)
          if (e.type === 'AssignmentExpression' && isFunction(e.right)) {
            visit(e.left)
            visitFunction(e.right, short(code.slice(e.left.start, e.left.end)).split('.').pop())
          } else {
            // What already logs does not need it twice.
            if (!/^console\s*\./.test(text)) {
              label(e.type === 'AssignmentExpression' ? `${short(code.slice(e.left.start, e.left.end))} =` : e.type === 'UpdateExpression' ? `${short(text)} →` : `${short(text)} →`)
              watch(i, e)
            }
            visit(e)
          }
          if (i >= 0) customAt.set(i, { offset: node.end, closing: true })
          return
        }
        case 'ReturnStatement':
          label('returns')
          if (inner.argument) watch(i, inner.argument)
          return visit(inner.argument)
        case 'ThrowStatement':
          label('throws')
          watch(i, inner.argument)
          return visit(inner.argument)
        case 'IfStatement':
          label(`if ${short(code.slice(inner.test.start, inner.test.end))} →`)
          watch(i, inner.test)
          visit(inner.test)
          visitBody(inner.consequent)
          visitBody(inner.alternate)
          return
        case 'SwitchStatement':
          label(`switch ${short(code.slice(inner.discriminant.start, inner.discriminant.end))} →`)
          watch(i, inner.discriminant)
          visit(inner.discriminant)
          for (const c of inner.cases) {
            visit(c.test)
            visitList(c.consequent)
          }
          return
        case 'ForOfStatement':
        case 'ForInStatement':
          visit(inner.right)
          turn(inner.left.type === 'VariableDeclaration' ? inner.left.declarations.flatMap((d: Any) => patternNames(d.id)) : [])
          return visitBody(inner.body)
        case 'ForStatement':
          for (const part of [inner.init, inner.test, inner.update]) visit(part)
          turn(inner.init?.type === 'VariableDeclaration' ? inner.init.declarations.flatMap((d: Any) => patternNames(d.id)) : [])
          return visitBody(inner.body)
        case 'WhileStatement':
        case 'DoWhileStatement':
          visit(inner.test)
          return visitBody(inner.body)
        case 'LabeledStatement':
          // A brace between the label and its loop would break "continue".
          return visit(inner.body)
        case 'TryStatement':
          visitList(inner.block.body)
          if (inner.handler) visitList(inner.handler.body.body)
          if (inner.finalizer) visitList(inner.finalizer.body)
          return
        case 'ClassDeclaration':
          return visitClass(inner)
        default:
          return visit(inner)
      }
    }

    const visitClass = (node: Any) => {
      const from = table.l.length
      visit(node.superClass)
      for (const member of node.body.body) {
        if (member.type === 'StaticBlock') visitList(member.body)
        else {
          if (member.computed) visit(member.key)
          const key = member.key?.name ?? String(member.key?.value ?? '')
          if (isFunction(member.value)) visitFunction(member.value, key)
          else visit(member.value)
        }
      }
      group(node, from)
    }

    const visit = (node: Any): void => {
      if (!node) return
      if (isFunction(node)) return visitFunction(node)
      switch (node.type) {
        case 'ClassExpression':
        case 'ClassDeclaration':
          return visitClass(node)
        case 'BlockStatement':
          return visitList(node.body)
        case 'ForStatement':
        case 'ForInStatement':
        case 'ForOfStatement':
        case 'WhileStatement':
        case 'DoWhileStatement':
          // Below a label.
          for (const part of [node.init, node.test, node.update, node.right]) visit(part)
          return visitBody(node.body)
        case 'Property':
          if (node.computed) visit(node.key)
          if (isFunction(node.value)) return visitFunction(node.value, node.key?.name)
          return visit(node.value)
        case 'CallExpression': {
          const callee = node.callee.type === 'MemberExpression' ? node.callee.property?.name : node.callee.name
          visit(node.callee)
          for (const a of node.arguments) if (!(isFunction(a) && ELSEWHERE.test(callee ?? ''))) visit(a)
          return
        }
      }
      for (const key of Object.keys(node)) {
        if (key === 'type' || key === 'start' || key === 'end') continue
        const child = node[key]
        if (Array.isArray(child)) for (const c of child) c && typeof c.type === 'string' && visit(c)
        else if (child && typeof child.type === 'string') visit(child)
      }
    }

    visitList(ast.body)
    if (!table.l.length) return undefined

    // The user's own messages and conditions are compiled in where their variables exist.
    const parses = (s: string) => {
      try {
        const node: Node = parseExpressionAt(s, 0, options)
        return !s.slice(node.end).trim()
      } catch {
        return false
      }
    }
    table.f.forEach((file, index) => {
      for (const point of points[file] ?? []) {
        if ((!point.message && !point.condition) || special(point)) continue
        const codes = messageParts(point.message ?? '').flatMap((p) => (p.code ? [p.code] : []))
        if (![...codes, ...(point.condition ? [point.condition] : [])].every(parses)) continue
        const i = probesAt(table, index, point.line).ids.find((n) => customAt.has(n))
        if (i === undefined || table.c?.[i]) continue
        const { offset, closing } = customAt.get(i)!
        const values = point.message ? codes : ["'reached'"]
        const text = `;if(${id}o(${i}))${id}x(${i},()=>[${point.condition ? `(${point.condition})` : 'true'},[${values.map((c) => `(${c})`).join(',')}]]);`
        if (closing) close(offset, text)
        else open(offset, text)
        ;(table.c ??= {})[i] = { line: point.line, message: point.message, condition: point.condition }
      }
    })

    // On the first line and hoisted: a function may be called before the module's own code runs.
    const json = JSON.stringify(table).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
    const helpers =
      `${MARK}function ${id}m(){var g=globalThis.__kunaiProbes;return ${id}.m=g?g(${json}):{n:[],o:[],d(){},v(){},x(){},z(){}}}` +
      `function ${id}(i){var m=${id}.m||${id}m();if(!m.n[i]++)m.d();if(m.o[i]>2)m.z(i)}` +
      `function ${id}o(i){return (${id}.m||${id}m()).o[i]}` +
      `function ${id}v(i,v){${id}.m.v(i,v,true)}` +
      `function ${id}e(i,v){var m=${id}.m||${id}m();if(m.o[i])m.v(i,v);return v}` +
      `function ${id}r(i,v){${id}(i);return ${id}e(i,v)}` +
      `function ${id}x(i,f){${id}.m.x(i,f)};`
    const directives = ast.body.filter((s: Any) => s.directive)
    let top = directives.length ? directives[directives.length - 1].end : 0
    if (!top && code.startsWith('#!')) top = (code.indexOf('\n') + 1 || code.length)
    opens.set(top, (top ? ';' : '') + helpers + (opens.get(top) ?? ''))

    const offsets = [...new Set([...opens.keys(), ...closes.keys()])].sort((a, b) => a - b)
    const edits = offsets.map((at) => ({ at, text: (closes.get(at) ?? '') + (opens.get(at) ?? '') }))
    let out = ''
    let last = 0
    for (const { at, text } of edits) {
      out += code.slice(last, at) + text
      last = at
    }
    out += code.slice(last)

    // Lines stay the same, columns move. The map moves with them, so that everything else keeps finding its place.
    const shifts = new Map<number, { column: number; by: number }[]>()
    for (const { at, text } of edits) {
      const line = lineOf(at)
      const list = shifts.get(line) ?? []
      list.push({ column: at - lineStarts[line], by: text.length })
      shifts.set(line, list)
    }
    const moved = (line: number, column: number): number => {
      let by = 0
      for (const s of shifts.get(line) ?? []) if (s.column <= column) by += s.by
      return column + by
    }
    let json2: object | undefined
    if (map) {
      const decoded = decodedMappings(map).map((segments, line) => segments.map((s) => [moved(line, s[0]), ...s.slice(1)] as typeof s))
      json2 = { version: 3, sources: map.sources, sourcesContent: map.sourcesContent, names: map.names, mappings: encode(decoded as Any) }
    } else if (isUrl) {
      // So that the browser's tools show the user's own code.
      const lines = code.split('\n').map((text, line) => {
        const columns = [0, ...[...text.matchAll(/[\w$]+|[^\s\w$]/g)].map((m) => m.index)]
        return [...new Set(columns)].map((c) => [moved(line, c), 0, line, c] as [number, number, number, number])
      })
      json2 = { version: 3, sources: [new URL(name).pathname], sourcesContent: [code], names: [], mappings: encode(lines) }
    }
    if (!json2) return out
    const comment = `//# sourceMappingURL=data:application/json;charset=utf-8;base64,${Buffer.from(JSON.stringify(json2)).toString('base64')}`
    if (start === undefined) return `${out}\n${comment}\n`
    const end = code.indexOf('\n', start)
    const tail = end < 0 ? '' : code.slice(end)
    return out.slice(0, out.length - (code.length - start)) + comment + tail
  }
}

function readMap(code: string, name: string): { map?: TraceMap; start?: number; base: string } {
  const isUrl = /^https?:/.test(name)
  const base = isUrl ? name : path.dirname(name)
  const start = code.lastIndexOf('//# sourceMappingURL=')
  if (start < 0) return { base }
  const url = /^\S*/.exec(code.slice(start + 21))![0]
  try {
    let json: string | undefined
    let from = base
    if (url.startsWith('data:')) {
      const comma = url.indexOf(',')
      json = /;base64$/.test(url.slice(0, comma)) ? Buffer.from(url.slice(comma + 1), 'base64').toString('utf8') : decodeURIComponent(url.slice(comma + 1))
    } else if (!isUrl) {
      const file = path.resolve(base, url)
      json = fs.readFileSync(file, 'utf8')
      from = path.dirname(file)
    }
    if (json) return { map: new FlattenMap(JSON.parse(json), null), start, base: from }
  } catch {}
  // A map that cannot be read here: its lines would be wrong.
  return isUrl ? { base, start, map: new TraceMap({ version: 3, sources: [], names: [], mappings: '' }) } : { base }
}
