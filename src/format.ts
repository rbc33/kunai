import type { Value } from './protocol'
import type { Step } from './resolver'

const IDENTIFIER = /^[\p{L}_$][\p{L}\p{N}_$]*$/u
const key = (k: string) => (IDENTIFIER.test(k) ? k : JSON.stringify(k))

function quote(s: string): string {
  const q = !s.includes("'") ? "'" : !s.includes('"') ? '"' : '`'
  return q + s.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t') + q
}

const named = (c: string, usual: string) => (c === usual || c === 'dict' ? '' : `${c} `)
/** In a Python dict, a key is a string like any other. */
const keyOf = (c: string, k: string) => (c === 'dict' ? quote(k) : key(k))

/** What goes around the items of a list. */
function brackets({ c, n }: { c: string; n: number }): [string, string] {
  if (c === 'Array' || c === 'list') return ['[', ']']
  if (c === 'tuple') return ['(', n === 1 ? ',)' : ')']
  if (c === 'set') return ['{', '}']
  return [`${c}(${n}) [`, ']']
}

/** One line, cut once it is longer than `max`. */
export function inline(value: Value, max = 200, nested = false): string {
  const list = <T>(items: T[], more: number | undefined, one: (item: T, room: number) => string): string => {
    const parts: string[] = []
    let length = 0
    for (const item of items) {
      if (length > max) return parts.join(', ') + ', …'
      const part = one(item, max - length)
      parts.push(part)
      length += part.length + 2
    }
    if (more) parts.push(`… ${more} more`)
    return parts.join(', ')
  }
  switch (value.t) {
    case 'string':
      return nested ? quote(value.v.length > max ? value.v.slice(0, max) + '…' : value.v) : value.v
    case 'prim':
    case 'fn':
    case 'text':
      return value.v
    case 'error':
      return `${value.name}: ${value.m}`
    case 'array':
      return brackets(value)[0] + list(value.p, value.x, (v, room) => inline(v, room, true)) + brackets(value)[1]
    case 'set':
      return `Set(${value.n}) {${list(value.p, value.x, (v, room) => inline(v, room, true))}}`
    case 'map':
      return `${value.c === 'dict' ? '' : `${value.c ?? 'Map'}(${value.n}) `}{${list(value.p, value.x, ([k, v], room) => `${inline(k, room, true)}${value.c ? ':' : ' =>'} ${inline(v, room, true)}`)}}`
    case 'object':
      return `${named(value.c, 'Object')}{${list(value.p, value.x, ([k, v], room) => `${keyOf(value.c, k)}: ${inline(v, room, true)}`)}}`
  }
}

/** Several lines, for hovers and the clipboard. */
export function pretty(value: Value, indent = '', nested = false): string {
  const short = inline(value, 100, nested)
  const flat = value.t === 'object' || value.t === 'array' || value.t === 'map' || value.t === 'set'
  if (value.t === 'error') {
    const stack = value.stack.includes(value.m) ? value.stack : `${value.name}: ${value.m}\n${value.stack}`.trimEnd()
    const extra = value.p.map(([k, v]) => `\n${indent}  ${key(k)}: ${pretty(v, indent + '  ', true)}`).join('')
    return stack.replace(/\n/g, `\n${indent}`) + extra
  }
  if (value.t === 'string') return nested ? quote(value.v) + (value.x ? `… ${value.x} more characters` : '') : value.v + (value.x ? `… ${value.x} more characters` : '')
  if (!flat || (short.length + indent.length <= 80 && !short.includes('…'))) return short
  const deeper = indent + '  '
  const rows: string[] =
    value.t === 'object'
      ? value.p.map(([k, v]) => `${keyOf(value.c, k)}: ${pretty(v, deeper, true)}`)
      : value.t === 'map'
        ? value.p.map(([k, v]) => `${inline(k, 100, true)}${value.c ? ':' : ' =>'} ${pretty(v, deeper, true)}`)
        : value.p.map((v) => pretty(v, deeper, true))
  if (value.x) rows.push(`… ${value.x} more`)
  const [open, close] =
    value.t === 'object' ? [`${named(value.c, 'Object')}{`, '}'] : value.t === 'array' ? brackets(value) : value.t === 'map' ? [value.c === 'dict' ? '{' : `${value.c ?? 'Map'}(${value.n}) {`, '}'] : [`Set(${value.n}) {`, '}']
  return `${open}\n${rows.map((r) => deeper + r).join(',\n')}\n${indent}${close}`
}

/** Applies the %s, %d, %i, %f, %o, %O, %j and %c of a console format string. */
export function applyFormat(args: Value[]): Value[] {
  const [first, ...rest] = args
  if (!first || first.t !== 'string' || !first.v.includes('%')) return args
  let used = 0
  const v = first.v.replace(/%([sdifoOjc%])/g, (all, kind: string) => {
    if (kind === '%') return rest.length ? '%' : all
    if (used >= rest.length) return all
    const arg = rest[used++]
    if (kind === 'c') return ''
    if (kind === 's') return inline(arg)
    if (kind === 'd' || kind === 'i' || kind === 'f') {
      const n = arg.t === 'prim' || arg.t === 'string' ? (kind === 'i' ? parseInt(arg.v, 10) : kind === 'f' ? parseFloat(arg.v) : arg.v.endsWith('n') ? arg.v : Number(arg.v)) : NaN
      return String(n)
    }
    return inline(arg, 200, true)
  })
  return [{ t: 'string', v }, ...rest.slice(used)]
}

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g

export function inlineArgs(args: Value[], max: number): string {
  const parts: string[] = []
  let length = 0
  for (const arg of args) {
    if (length > max) break
    const part = inline(arg, max - length)
    parts.push(part)
    length += part.length + 1
  }
  const line = parts.join(' ').replace(ANSI, '').replace(/\s+/g, ' ').trim()
  return line.length > max ? line.slice(0, max - 1) + '…' : line
}

/** What a logpoint adds to the value of its line: the time, or why a hook ran. */
export const isAside = (log: Loggable): boolean => log.method === 'logpoint' && log.args[0]?.t === 'text' && /^[⏱↻]/.test(log.args[0].v)

export function prettyArgs(args: Value[]): string {
  // Reads as a sentence.
  if (args[0]?.t === 'text' && args[0].v.startsWith('↻')) return args.map((a) => pretty(a)).join(' ')
  return args.map((a) => pretty(a)).join(args.some((a) => a.t !== 'string' && a.t !== 'prim' && a.t !== 'text') ? '\n' : ' ').replace(ANSI, '')
}

/** The children to show below a value in a tree. */
export function children(value: Value): [string, Value][] {
  let items: [string, Value][] = []
  if (value.t === 'object') items = value.p
  else if (value.t === 'error') items = [...value.p]
  else if (value.t === 'array' || value.t === 'set') items = value.p.map((v, i) => [String(i), v])
  else if (value.t === 'map') items = value.p.map(([k, v]) => [inline(k, 60, true), v])
  const more = 'x' in value && value.t !== 'string' ? value.x : undefined
  return more ? [...items, ['…', { t: 'text', v: `${more} more` }]] : items
}

interface Loggable {
  method: string
  args: Value[]
  trail?: Step[]
}

export const place = ({ at }: Step): string => `${at.file.split(/[\\/]/).pop()}:${at.line + 1}`

/** A log on one line. A trace goes on with its callers. */
export function inlineLog(log: Loggable, max: number): string {
  if (log.method !== 'trace') return inlineArgs(log.args, max)
  const callers = (log.trail ?? []).slice(1).map((s) => ` ← ${s.name === '(anonymous)' ? '' : s.name + ' '}${place(s)}`)
  const line = (inlineArgs(log.args, max) || 'Trace') + callers.join('')
  return line.length > max ? line.slice(0, max - 1) + '…' : line
}

export function prettyLog(log: Loggable): string {
  const steps = (log.trail ?? []).map((s) => `\n    at ${s.name} (${place(s)})`)
  return (prettyArgs(log.args) || (log.method === 'trace' ? 'Trace' : '')) + steps.join('')
}

/** One property per line all the way down, so that a diff shows exactly what changed. */
export function expanded(value: Value, indent = '', nested = false): string {
  const items = children(value)
  if (value.t === 'error') {
    const more = items.map(([k, v]) => `\n${indent}  ${k}: ${expanded(v, indent + '  ', true)}`).join('')
    return `${value.name}: ${value.m}${more}`
  }
  if (!items.length) return value.t === 'string' && !nested ? value.v : inline(value, 100000, true)
  const deeper = indent + '  '
  const list = value.t === 'array' || value.t === 'set'
  const name = value.t === 'object' ? (/^(Object|dict)$/.test(value.c) ? '' : `${value.c} `) : value.t === 'array' ? (/^(Array|list)$/.test(value.c) ? '' : `${value.c} `) : value.t === 'map' ? (value.c === 'dict' ? '' : `${value.c ?? 'Map'} `) : 'Set '
  const rows = items.map(([k, v]) => `${deeper}${list && k !== '…' ? '' : `${k}: `}${expanded(v, deeper, true)},`)
  return `${name}${list ? '[' : '{'}\n${rows.join('\n')}\n${indent}${list ? ']' : '}'}`
}

export const expandedLog = (log: Loggable): string => log.args.map((a) => expanded(a)).join('\n') + '\n'

const scalar = (v: Value | undefined): string | undefined => (v?.t === 'prim' || (v?.t === 'string' && v.v.length <= 20) ? inline(v, 24, true) : undefined)

/** "12 → 14 → 20": how a simple value changed, or nothing if it did not. */
export function trend(logs: Loggable[], max = 5): string {
  const seen: string[] = []
  for (const log of logs) {
    const value = scalar(log.args[log.args.length - 1])
    if (value === undefined) return ''
    if (value !== seen[seen.length - 1]) seen.push(value)
  }
  if (seen.length < 2) return ''
  return (seen.length > max ? '… → ' : '') + seen.slice(-max).join(' → ')
}
