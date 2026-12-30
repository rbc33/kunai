import { FlattenMap, LEAST_UPPER_BOUND, originalPositionFor, TraceMap } from '@jridgewell/trace-mapping'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Session, Via } from './protocol'
import { parseStack, type Frame } from './stack'

export interface Location {
  file: string
  /** 0-based. */
  line: number
  column: number
}

/** One step of a call stack in the user's code. */
export interface Step {
  name: string
  at: Location
}

export interface Origin {
  session: Session
  via?: Via
  scripts?: string[]
  evals?: Record<string, string>
}

interface Script {
  text: string
  map?: TraceMap
  /** Where relative sources start: a directory, or a URL. */
  base: string
}

const MAX_SCRIPT = 80 * 1024 * 1024
const MAX_CACHED = 300

const isLoopback = (host: string) => /^(localhost|127(\.\d+){3}|\[::1\]|.+\.localhost)$/i.test(host)

function parseMap(json: string): TraceMap | undefined {
  try {
    return new FlattenMap(JSON.parse(json.replace(/^\)\]\}'[^\n]*\n/, '')), null)
  } catch {
    return undefined
  }
}

function decodeDataUrl(url: string): string | undefined {
  const comma = url.indexOf(',')
  if (comma < 0) return undefined
  try {
    return /;base64$/i.test(url.slice(0, comma)) ? Buffer.from(url.slice(comma + 1), 'base64').toString('utf8') : decodeURIComponent(url.slice(comma + 1))
  } catch {
    return undefined
  }
}

function mapUrl(text: string): string | undefined {
  const at = text.lastIndexOf('sourceMappingURL=')
  if (at < 3 || !/\/[/*][#@] ?$/.test(text.slice(Math.max(0, at - 4), at))) return undefined
  const url = /^[^\s*]+/.exec(text.slice(at + 17))?.[0]
  // In a comment at the end, not in the middle of a program that handles source maps.
  return url && text.length - at - 17 - url.length < 2000 ? url : undefined
}

/** Asks a server on this machine. */
export function get(url: string, port: number | undefined): Promise<string | undefined> {
  return new Promise((resolve) => {
    const target = new URL(url)
    const secure = target.protocol === 'https:'
    const options: https.RequestOptions = {
      // The dev server that relayed the page is on this machine, whatever name the page used for it.
      host: port ? 'localhost' : target.hostname.replace(/^\[|\]$/g, ''),
      port: port || target.port || (secure ? 443 : 80),
      path: target.pathname + target.search,
      headers: { host: target.host, accept: '*/*' },
      timeout: 5000,
      // Dev certificates are self-signed, and this connection does not leave the machine.
      rejectUnauthorized: false,
    }
    const req = (secure ? https : http).get(options, (res) => {
      if (res.statusCode !== 200) {
        res.resume()
        return resolve(undefined)
      }
      const chunks: Buffer[] = []
      let size = 0
      res.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > MAX_SCRIPT) req.destroy()
        else chunks.push(chunk)
      })
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      res.on('error', () => resolve(undefined))
    })
    req.on('timeout', () => req.destroy())
    req.on('error', () => resolve(undefined))
    req.on('close', () => resolve(undefined))
  })
}

const CALL = /\bconsole\s*\.\s*\w+|\bfetch\s*\(|\bthrow\b/g

/**
 * devtool "eval" has no source map. Compilation keeps the order of the calls, so the third console.log of the module is
 * the third one of the file. If their numbers differ (one is in a comment, or was removed) there is no answer.
 */
function matchCall(code: string, frame: Frame, source: string): number | undefined {
  let offset = frame.column
  const lines = code.split('\n')
  for (let i = 0; i < frame.line - 1; i++) offset += (lines[i]?.length ?? 0) + 1
  const calls = [...code.matchAll(CALL)]
  const call = calls.filter((c) => c.index <= offset).pop()
  if (!call || offset - call.index > (lines[frame.line - 1]?.length ?? 0)) return undefined
  const same = calls.filter((c) => c[0] === call[0])
  const originals = [...source.matchAll(CALL)].filter((c) => c[0] === call[0])
  if (same.length !== originals.length) return undefined
  return source.slice(0, originals[same.indexOf(call)].index).split('\n').length - 1
}

/** Finds the line of the user's source behind a stack trace. */
export class Resolver {
  private roots: { given: string; real: string }[] = []
  private readonly cache = new Map<string, { version: string; script: Promise<Script | undefined> }>()
  private readonly exists = new Map<string, boolean>()
  private readonly evalMaps = new Map<string, TraceMap>()

  constructor(roots: string[]) {
    this.setRoots(roots)
  }

  setRoots(roots: string[]): void {
    this.roots = roots.map((given) => {
      let real = given
      try {
        real = fs.realpathSync(given)
      } catch {}
      return { given, real }
    })
    this.exists.clear()
  }

  /** The first frame that is in the workspace and outside node_modules. */
  async resolve(stack: string, origin: Origin): Promise<Location | undefined> {
    for (const frame of parseStack(stack)) {
      try {
        const location = await this.resolveFrame(frame, origin)
        if (location === 'unknown') return undefined
        if (location) return location
      } catch {}
    }
    return undefined
  }

  /** Every call in the workspace, innermost first. */
  async trail(stack: string, origin: Origin): Promise<Step[]> {
    const steps: Step[] = []
    for (const frame of parseStack(stack)) {
      const at = await this.resolveFrame(frame, origin).catch(() => undefined)
      if (at && at !== 'unknown') steps.push({ name: frame.name ?? '(anonymous)', at })
    }
    return steps
  }

  /** "unknown": user code for sure, but not where. An outer frame would be a wrong answer. */
  private async resolveFrame(frame: Frame, origin: Origin): Promise<Location | 'unknown' | undefined> {
    const { url } = frame
    const evaluated = origin.evals?.[url]
    if (typeof evaluated === 'string') {
      let map = this.evalMaps.get(evaluated)
      if (!map) {
        map = parseMap(decodeDataUrl(evaluated) ?? '')
        if (!map) return 'unknown'
        this.evalMaps.set(evaluated, map)
        if (this.evalMaps.size > 50) this.evalMaps.delete(this.evalMaps.keys().next().value!)
      }
      return this.trace({ text: '', map, base: url }, frame, origin)
    }
    // A hot update of Turbopack whose map is not known: the file of that name has other lines.
    if (/\?id=(%5B|\[)project/.test(url)) return 'unknown'
    if (/^(webpack-internal|webpack|turbopack):/.test(url)) return this.resolveBundled(frame, origin)
    if (/^https?:/.test(url)) {
      const script = await this.fetchScript(url, origin)
      const mapped = script?.map && this.trace(script, frame, origin)
      if (mapped) return mapped
      // A map that does not know the position means generated code.
      if (script?.map) return undefined
      return this.at(this.fileOfPath(new URL(url).pathname, origin), frame.line, frame.column)
    }
    const file = url.startsWith('file:') ? fileURLToPath(url) : url
    if (!path.isAbsolute(file)) return undefined
    const script = origin.session.language ? undefined : this.readScript(file)
    if (script?.map) return this.trace(script, frame, origin)
    return this.at(this.inWorkspace(file), frame.line, frame.column)
  }

  /** The workspace file of a source name: a path, a URL path, or what a source map says. */
  sourceFile(source: string, base: string, cwd: string): string | undefined {
    const origin: Origin = { session: { id: '', key: '', kind: 'node', name: '', cwd } }
    const file = this.fileOfSource(source, base, origin)
    return file ?? (!base && source.startsWith('/') ? this.fileOfPath(source, origin) : undefined)
  }

  /** The same file as the workspace names it, if it is there. */
  workspaceFile(file: string): string | undefined {
    return this.inWorkspace(file)
  }

  private at(file: string | undefined, line: number, column: number): Location | undefined {
    return file ? { file, line: Math.max(0, line - 1), column: Math.max(0, column - 1) } : undefined
  }

  private trace(script: Script, frame: Frame, origin: Origin): Location | undefined {
    const needle = { line: frame.line, column: Math.max(0, frame.column - 1) }
    let found = originalPositionFor(script.map!, needle)
    if (!found.source) found = originalPositionFor(script.map!, { ...needle, bias: LEAST_UPPER_BOUND })
    if (!found.source) return undefined
    return this.at(this.fileOfSource(found.source, script.base, origin), found.line!, found.column! + 1)
  }

  // --- Generated code -------------------------------------------------------------------------------------------------

  private remember(key: string, version: string, load: () => Promise<Script | undefined>): Promise<Script | undefined> {
    const known = this.cache.get(key)
    if (known && known.version === version) return known.script
    const script = load()
    this.cache.delete(key)
    this.cache.set(key, { version, script })
    if (this.cache.size > MAX_CACHED) this.cache.delete(this.cache.keys().next().value!)
    return script
  }

  private readonly disk = new Map<string, { version: number; script: Script | undefined }>()

  private readScript(file: string): Script | undefined {
    let version = 0
    try {
      const stat = fs.statSync(file)
      if (stat.size > MAX_SCRIPT) return undefined
      version = stat.mtimeMs
    } catch {
      return undefined
    }
    const known = this.disk.get(file)
    if (known && known.version === version) return known.script
    const text = fs.readFileSync(file, 'utf8')
    const script: Script = { text, base: path.dirname(file) }
    const url = mapUrl(text)
    if (url?.startsWith('data:')) script.map = parseMap(decodeDataUrl(url) ?? '')
    else if (url && !/^[a-z]+:/i.test(url)) {
      let target = path.resolve(path.dirname(file), url)
      try {
        if (!fs.existsSync(target)) target = path.resolve(path.dirname(file), decodeURIComponent(url))
        script.map = parseMap(fs.readFileSync(target, 'utf8'))
        script.base = path.dirname(target)
      } catch {}
    }
    this.disk.set(file, { version, script })
    if (this.disk.size > MAX_CACHED) this.disk.delete(this.disk.keys().next().value!)
    return script
  }

  /** Only from the dev server that sent the message, or another server on this machine. */
  private fetchScript(url: string, origin: Origin): Promise<Script | undefined> {
    const target = new URL(url)
    const { via, session } = origin
    const port = via && target.origin === session.key.split('#')[0] ? via.port : undefined
    if (!port && !isLoopback(target.hostname)) return Promise.resolve(undefined)
    if (port) target.protocol = via!.secure ? 'https:' : 'http:'
    return this.remember(url, session.id, async () => {
      const text = await get(target.href, port)
      if (text === undefined) return undefined
      const script: Script = { text, base: url }
      const ref = mapUrl(text)
      if (ref?.startsWith('data:')) script.map = parseMap(decodeDataUrl(ref) ?? '')
      else if (ref) {
        const mapAt = new URL(ref, target)
        if (mapAt.origin === target.origin) {
          script.map = parseMap((await get(mapAt.href, port)) ?? '')
          script.base = new URL(ref, url).href
        }
      }
      return script
    })
  }

  /** webpack's eval devtools: the name tells the file, and the eval'd text inside a loaded script tells the line. */
  private async resolveBundled(frame: Frame, origin: Origin): Promise<Location | 'unknown' | undefined> {
    const name = frame.url
    const file = this.fileOfSource(name, '', origin)
    if (!file) return undefined
    const code = await this.evalCode(name, origin)
    if (!code) return 'unknown'
    const ref = mapUrl(code)
    const map = ref?.startsWith('data:') ? parseMap(decodeDataUrl(ref) ?? '') : undefined
    if (map) {
      const found = originalPositionFor(map, { line: frame.line, column: Math.max(0, frame.column - 1) })
      if (found.source) return this.at(file, found.line, found.column + 1)
    }
    const line = matchCall(code, frame, fs.readFileSync(file, 'utf8'))
    return line === undefined ? 'unknown' : { file, line, column: 0 }
  }

  private async evalCode(name: string, origin: Origin): Promise<string | undefined> {
    const marker = `sourceURL=${name}`
    const find = (text: string): string | undefined => {
      for (let at = text.lastIndexOf(marker); at >= 0; at = text.lastIndexOf(marker, at - 1)) {
        if (!/^(\\n|")/.test(text.slice(at + marker.length, at + marker.length + 2))) continue
        const start = Math.max(text.lastIndexOf('eval(__webpack_require__.ts("', at), text.lastIndexOf('eval("', at))
        if (start < 0) return undefined
        const open = text.indexOf('"', start)
        const close = text.indexOf('"', at)
        try {
          return JSON.parse(text.slice(open, close + 1))
        } catch {
          return undefined
        }
      }
      return undefined
    }
    // The newest script first: a hot update replaces the module.
    for (const url of [...(origin.scripts ?? [])].reverse()) {
      // A program names files, a page names URLs.
      const script = /^https?:/.test(url) ? await this.fetchScript(url, origin) : origin.session.kind === 'node' ? this.readScript(url) : undefined
      const code = script && find(script.text)
      if (code) return code
    }
    return undefined
  }

  // --- Source names to files ------------------------------------------------------------------------------------------

  private fileOfSource(source: string, base: string, origin: Origin): string | undefined {
    if (source.startsWith('file:')) {
      try {
        return this.inWorkspace(fileURLToPath(source))
      } catch {
        return undefined
      }
    }
    const bundled = /^(?:webpack-internal|webpack|turbopack):\/\/[^/]*\/(?:\([\w-]+\)\/)?(?:\[project\]\/)?(.*?)(?:\?\w*)?$/.exec(source)
    if (bundled) {
      const name = bundled[1]
      if (name.includes('node_modules/')) return undefined
      if (path.isAbsolute(name)) return this.inWorkspace(name)
      return this.fileOfPath('/' + path.posix.normalize(name).replace(/^(\.\.\/)+/, ''), origin)
    }
    if (/^https?:/.test(base)) {
      if (path.isAbsolute(source)) {
        const file = this.inWorkspace(source)
        if (file) return file
      }
      return this.fileOfPath(new URL(source, base).pathname, origin)
    }
    return this.inWorkspace(path.resolve(base, source))
  }

  /** The file a dev server shows at a path. */
  private fileOfPath(pathname: string, { session, via }: Origin): string | undefined {
    let name = pathname
    try {
      name = decodeURIComponent(pathname)
    } catch {}
    if (name.startsWith('/@fs/')) return this.inWorkspace(name.slice(/^\/@fs\/[a-z]:/i.test(name) ? 5 : 4))
    if (name.includes('/node_modules/')) return undefined
    const names = name.endsWith('/') ? [name + 'index.html', name + 'index.php'] : path.extname(name) ? [name] : [name, name + '.html', name + '/index.html']
    const starts = [via?.cwd ?? session.cwd, ...this.roots.map((r) => r.given)].filter((r): r is string => !!r)
    for (const candidate of names) {
      const segments = candidate.split('/').filter(Boolean)
      // The workspace may be a folder inside of what is served, such as a WordPress theme.
      for (let from = 0; from === 0 || from < segments.length - 1; from++) {
        const tail = segments.slice(from)
        for (const root of new Set(starts)) {
          for (const dir of ['', 'public', 'src', 'static', 'app', 'www', 'dist', 'build']) {
            const file = this.inWorkspace(path.join(root, dir, ...tail))
            if (file) return file
          }
        }
      }
    }
    return undefined
  }

  private inWorkspace(file: string): string | undefined {
    const normal = path.normalize(file)
    if (/[\\/](node_modules|site-packages)[\\/]/.test(normal)) return undefined
    for (const { given, real } of this.roots) {
      for (const root of [given, real]) {
        if (!normal.startsWith(root.endsWith(path.sep) ? root : root + path.sep)) continue
        const result = path.join(given, path.relative(root, normal))
        return this.isFile(result) ? result : undefined
      }
    }
    return undefined
  }

  private isFile(file: string): boolean {
    if (this.exists.get(file)) return true
    let yes = false
    try {
      yes = fs.statSync(file).isFile()
    } catch {}
    // Only hits are kept: a missing file may be created later.
    if (yes) this.exists.set(file, true)
    return yes
  }
}
