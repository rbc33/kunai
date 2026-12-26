// Puts probes in the code that a Node program loads, and in the scripts that its HTTP servers send.
import type { IncomingMessage, ServerResponse } from 'node:http'
import nodeModule from 'node:module'
import { fileURLToPath } from 'node:url'
import type { Control } from '../protocol'
import { get } from '../resolver'
import { externalMap, Instrumenter } from './instrument'
import { contains } from './registry'
import { PAGE_RUNTIME, patchRuntime } from './turbopack'

export class Loader {
  private readonly instrumenter: Instrumenter

  constructor(private readonly folders: string[], private readonly cwd: string, private readonly control: () => Control) {
    this.instrumenter = new Instrumenter(folders)
  }

  private file(code: string, file: string): string | undefined {
    if (!this.folders.some((f) => contains(f, file)) || /[\\/]node_modules[\\/]/.test(file)) return undefined
    return this.instrumenter.run({ code, name: file, cwd: this.cwd, points: this.control().points })
  }

  /** A module that is about to be evaluated as text. */
  evalModule(code: string): string {
    const name = /\/\/# sourceURL=(\S+)/.exec(code.slice(code.lastIndexOf('//# sourceURL=')))?.[1] ?? 'eval'
    return this.instrumenter.run({ code, name, cwd: this.cwd, points: this.control().points }) ?? code
  }

  /** CommonJS through _compile, which transpilers call with their output. ES modules through the loader hooks. */
  installInNode(): void {
    const M = nodeModule as any
    const strip = (code: string): string => M.stripTypeScriptTypes(code)
    const compile = M.prototype._compile
    const self = this
    M.prototype._compile = function (content: string, file: string, ...rest: unknown[]) {
      return compile.call(this, self.file(content, file) ?? content, file, ...rest)
    }
    if (typeof M.registerHooks !== 'function') return
    const load = (url: string, context: unknown, next: (url: string, context: unknown) => any) => {
      const result = next(url, context)
      try {
        // CommonJS goes through _compile later.
        if (!url.startsWith('file:') || !/^module/.test(result.format ?? '') || result.source == null) return result
        const file = fileURLToPath(url)
        let code = typeof result.source === 'string' ? result.source : Buffer.from(result.source).toString('utf8')
        const typed = result.format === 'module-typescript'
        if (typed) code = strip(code)
        const source = self.file(code, file)
        if (source) return { ...result, source, format: 'module' }
      } catch {}
      return result
    }
    // The last hook sees the final code, after a transpiler such as tsx: it goes back to the end when others come.
    const register = M.registerHooks
    let ours = register({ load })
    M.registerHooks = function (hooks: unknown) {
      const theirs = register.call(this, hooks)
      ours.deregister()
      ours = register({ load })
      return theirs
    }
    M.syncBuiltinESMExports?.()
  }

  /** A script for a page. It is held back until it is complete, and any other response is left alone. */
  wrapScript(req: IncomingMessage, res: ServerResponse): void {
    const dest = req.headers['sec-fetch-dest']
    const [path] = (req.url ?? '').split('?')
    const isScript = dest ? dest === 'script' || dest === 'empty' : true
    if (req.method !== 'GET' || !isScript || !/\.(m?[jt]sx?|vue|svelte)$/.test(path)) return
    if (/\/node_modules\/|^\/@(vite|id|react-refresh)/.test(path)) return
    delete req.headers['accept-encoding']
    delete req.headers['if-none-match']
    delete req.headers['if-modified-since']
    delete req.headers.range

    const { writeHead, write, end } = res
    const chunks: Buffer[] = []
    let head: any[] | undefined
    /** Undefined until the first byte says what this is. */
    let holding: boolean | undefined
    const header = (name: string): string => {
      const passed = head?.[head.length - 1]
      if (passed && typeof passed === 'object' && !Array.isArray(passed)) for (const k of Object.keys(passed)) if (k.toLowerCase() === name) return String(passed[k])
      return String(res.getHeader(name) ?? '')
    }
    const decide = (): boolean => (holding ??= (head ? head[0] : res.statusCode) === 200 && !Array.isArray(head?.[head!.length - 1]) && /javascript/.test(header('content-type')) && !header('content-encoding').replace('identity', ''))
    const add = (chunk: any, encoding: any) => {
      if (chunk !== undefined && chunk !== null && typeof chunk !== 'function') chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, typeof encoding === 'string' ? (encoding as BufferEncoding) : 'utf8') : Buffer.from(chunk))
    }
    const release = () => {
      Object.assign(res, { writeHead, write, end })
    }

    res.writeHead = function (...args: any[]) {
      head = args
      if (decide()) return res
      release()
      return writeHead.apply(res, args as any)
    } as any
    res.write = function (...args: any[]) {
      if (!decide()) {
        release()
        return write.apply(res, args as any)
      }
      add(args[0], args[1])
      const done = args.find((a) => typeof a === 'function')
      if (done) process.nextTick(done)
      return true
    } as any
    res.end = function (this: ServerResponse, ...args: any[]) {
      const hold = decide()
      release()
      if (!hold) return end.apply(res, args as any)
      add(args[0], args[1])
      const body = Buffer.concat(chunks)
      const code = body.toString('utf8')
      const secure = !!(req.socket as any).encrypted
      const name = `${secure ? 'https' : 'http'}://${req.headers.host ?? 'localhost'}${req.url}`
      const done = args.find((a) => typeof a === 'function')
      const send = (mapJson?: string) => {
        let instrumented: string | undefined
        try {
          if (PAGE_RUNTIME.test(req.url!)) instrumented = patchRuntime(code)
          else if (control().instrument) instrumented = instrumenter.run({ code, name, cwd, points: control().points, mapJson })
        } catch {}
        const out = instrumented === undefined ? body : Buffer.from(instrumented)
        const passed = head?.[head.length - 1]
        if (passed && typeof passed === 'object') for (const k of Object.keys(passed)) if (/^(content-length|etag|last-modified|cache-control)$/i.test(k)) delete passed[k]
        for (const name of ['etag', 'last-modified', 'transfer-encoding']) res.removeHeader(name)
        res.setHeader('cache-control', 'no-store')
        res.setHeader('content-length', out.length)
        if (head) writeHead.apply(res, head as any)
        if (done) (end as any).call(res, out, done)
        else (end as any).call(res, out)
      }
      const map = control().instrument && !PAGE_RUNTIME.test(req.url!) ? externalMap(code) : undefined
      if (!map) send()
      // The same server has it. Without it the script goes out as it is.
      else get(new URL(map, name).href, req.socket.localPort).then(send, () => send())
      return res
    } as any
    const { instrumenter, cwd, control } = this
  }
}
