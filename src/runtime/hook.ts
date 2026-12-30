// Loaded with `node --require` (or `bun --preload`) in the user's own programs. It must never throw, never keep a
// program alive for long, and do nothing at all outside folders that Kunai knows.
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import nodeModule from 'node:module'
import path from 'node:path'
import type { Batch, Control, RawEntry, Session } from '../protocol'
import { EVAL_BUNDLE, patchConsole, patchFetch, Queue, sendUncaught } from './capture'
import { wrapHtml } from './html'
import type { Loader } from './loader'
import { Probes } from './probes'
import { contains, HOME, serversFor } from './registry'
import { Evals, PAGE_RUNTIME, patchRuntime, SERVER_RUNTIME } from './turbopack'

const PREFIX = '/__kunai/'
const MAX_BODY = 20 * 1024 * 1024
const PACKAGE_MANAGERS = /[\\/](npm|npx|pnpm|pnpx|yarn|corepack|bunx)(-cli)?(\.c?js)?$/
const CODING_AGENTS = /[\\/]node_modules[\\/](@anthropic-ai|@openai|@google[\\/]gemini-cli|opencode-ai)[\\/]/

const findServer = (cwd: string) => serversFor(cwd)[0]

function main(): void {
  const g = globalThis as any
  if (g.__kunai) return
  g.__kunai = true
  const env = process.env
  // The editor's own processes, when it was started from a prepared terminal.
  if (env.KUNAI_DISABLE || env.VSCODE_ESM_ENTRYPOINT || env.VSCODE_AMD_ENTRYPOINT) return
  const program = process.argv[1] || ''
  if (PACKAGE_MANAGERS.test(program) || CODING_AGENTS.test(program) || contains(HOME, program)) return
  // A program compiled with Bun, such as a coding agent, reads BUN_OPTIONS too. It is not the user's project.
  if (process.versions.bun && !/^bun(-\w+)?(\.exe)?$/i.test(path.basename(process.execPath))) return
  const cwd = process.cwd()
  const found = findServer(cwd)
  if (!found) return
  let server = found

  let control: Control = found.registration.control ?? { version: 0, instrument: false, points: {} }
  // Under a debugger the breakpoints are its own, and its columns have to be the real ones.
  const debugged = /--inspect/.test(`${process.execArgv.join(' ')} ${env.NODE_OPTIONS ?? ''}`)
  const instrumented = control.instrument && !debugged && !process.versions.bun

  const request = http.request
  const later = setTimeout
  const { id: serverId } = found
  let threadId = 0
  try {
    threadId = require('node:worker_threads').threadId
  } catch {}
  const sessionId = `${process.pid}.${threadId}.${Date.now()}`
  let session: Session | undefined
  // At the first log and not now: a worker thread does not know its argv while it preloads modules.
  const describe = (): Session => {
    const main = process.argv[1] || ''
    return (session ??= {
      id: sessionId,
      key: `${cwd}|${process.argv.slice(1).join(' ')}|${threadId}`,
      kind: 'node',
      name: path.basename(main) || 'node',
      cwd,
      pid: process.pid,
      ppid: process.ppid,
      tool: /[\\/]node_modules[\\/]/.test(main) || undefined,
      instrumented: instrumented || undefined,
    })
  }

  const pending = new Map<string, string>()

  function post(body: string, headers: Record<string, string>, done: (ok: boolean) => void): void {
    const { port, token } = server.registration
    const req = request({ host: '127.0.0.1', port, path: '/batch', method: 'POST', agent: false, timeout: 3000, headers: { ...headers, 'x-kunai-token': token, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => {
      res.resume()
      done(res.statusCode === 204)
    })
    req.on('timeout', () => req.destroy())
    req.on('error', () => done(false))
    req.end(body)
  }

  function deliver(body: string, headers: Record<string, string>, done: () => void): void {
    post(body, headers, (ok) => {
      if (ok) return done()
      // The window was reloaded: it may listen somewhere else now.
      const again = findServer(cwd)
      if (!again || (again.registration.port === server.registration.port && again.registration.token === server.registration.token)) return done()
      server = again
      post(body, headers, done)
    })
  }

  function leaveFile(id: string, body: string): boolean {
    try {
      const file = path.join(HOME, 'spool', serverId, id)
      fs.writeFileSync(file + '.tmp', body, { mode: 0o600 })
      fs.renameSync(file + '.tmp', file + '.json')
      return true
    } catch {
      return false
    }
  }

  // Test runners kill their workers as soon as the last test ends, without an "exit" event. A request could be lost.
  const shortLived = threadId > 0 || (!!process.send && /[\\/]node_modules[\\/]/.test(program))
  let sent = 0
  const evals = new Evals()
  const deliverBatch = (entries: RawEntry[], dropped?: number, coverage?: Batch['coverage'], hints?: Batch['hints']) => {
    const batch: Batch = { id: `${sessionId}.${sent++}`, session: describe(), entries, dropped, coverage, hints }
    if (entries.some((e) => EVAL_BUNDLE.test(e.stack))) {
      batch.scripts = Object.keys(require.cache).filter((f) => f.startsWith(cwd) && !/[\\/]node_modules[\\/]/.test(f)).slice(-500)
    }
    batch.evals = evals.of(entries.map((e) => e.stack))
    const body = JSON.stringify(batch)
    if (shortLived && leaveFile(batch.id, body)) return
    pending.set(batch.id, body)
    deliver(body, {}, () => pending.delete(batch.id))
  }
  const queue = new Queue(deliverBatch, later, shortLived ? 0 : 40)
  const send = (e: RawEntry) => queue.push(e)

  let coverageTimer: ReturnType<typeof setTimeout> | undefined
  const sendCoverage = () => {
    coverageTimer = undefined
    const coverage = probes.take()
    const hints = probes.takeHints()
    if (coverage.length || hints.length) deliverBatch([], undefined, coverage, hints)
  }
  const probes = new Probes(send, () => {
    if (coverageTimer) return
    coverageTimer = later(sendCoverage, shortLived ? 0 : 300)
    // The "exit" event sends the rest.
    if (!shortLived) coverageTimer.unref?.()
  })
  g.__kunaiProbes = probes.make
  probes.apply(control)

  /** Loaded with the first need: it brings a JavaScript parser. */
  let loader: Loader | undefined
  const getLoader = (): Loader => {
    if (!loader) {
      const { Loader: L } = require(path.join(HOME, 'loader.cjs')) as typeof import('./loader')
      loader = new L(found.registration.folders, cwd, () => control)
    }
    return loader
  }
  if (/[\\/]next([\\/]|$)/.test(program)) {
    g.__kunaiEval = (code: string) => {
      try {
        if (instrumented) code = getLoader().evalModule(code)
        evals.add(code)
      } catch {}
      return code
    }
    const { prototype } = nodeModule as any
    const compile = prototype._compile
    prototype._compile = function (content: string, file: string, ...rest: unknown[]) {
      return compile.call(this, SERVER_RUNTIME.test(file) ? patchRuntime(content) : content, file, ...rest)
    }
  }
  if (instrumented) getLoader().installInNode()

  // The editor writes its breakpoints in the registration. Pages wait for them here.
  const waiting = new Set<() => void>()
  fs.watchFile(path.join(HOME, 'servers', `${serverId}.json`), { interval: 400, persistent: false }, () => {
    const next = findServer(cwd)?.registration.control
    if (!next || next.version === control.version) return
    control = next
    probes.apply(control)
    for (const wake of [...waiting]) wake()
  })

  // Nothing asynchronous runs after "exit": what was not delivered is left in a file for the editor.
  process.on('exit', () => {
    queue.flush()
    sendCoverage()
    for (const [id, body] of pending) leaveFile(id, body)
  })

  patchConsole(console, send)
  // Test runners replace the console with one of their own.
  try {
    const consoleModule = require('node:console')
    const Original = consoleModule.Console
    const Patched = function (this: unknown, ...args: any[]) {
      const instance = Reflect.construct(Original, args, new.target || Patched)
      patchConsole(instance, send)
      return instance
    } as any
    Patched.prototype = Original.prototype
    Object.setPrototypeOf(Patched, Original)
    consoleModule.Console = Patched
    ;(nodeModule as any).syncBuiltinESMExports?.()
  } catch {}

  process.on('uncaughtExceptionMonitor', (error) => sendUncaught(send, error))
  if (found.registration.network) patchFetch(g, send, () => false)

  // Any HTTP server in the program: pages get the client script, and its messages are relayed to the editor.
  function relay(req: http.IncomingMessage, res: http.ServerResponse): void {
    const reply = (status: number, type?: string, body?: string) => {
      res.writeHead(status, { 'cache-control': 'no-store', ...(type ? { 'content-type': type } : {}) })
      res.end(body)
    }
    if (req.method === 'GET' && req.url!.startsWith(PREFIX + 'client.js')) {
      let source = ''
      try {
        source = fs.readFileSync(path.join(HOME, 'client.js'), 'utf8')
      } catch {}
      const start = control.instrument ? `window.__kunaiControl=${JSON.stringify(control).replace(/</g, '\\u003c')};` : ''
      return reply(200, 'text/javascript; charset=utf-8', start + source)
    }
    const site = req.headers['sec-fetch-site']
    if (req.method === 'GET' && req.url!.startsWith(PREFIX + 'control') && (!site || site === 'same-origin')) {
      const answer = () => {
        clearTimeout(timer)
        waiting.delete(answer)
        reply(200, 'application/json', JSON.stringify(control))
      }
      const timer = later(answer, 25000)
      timer.unref?.()
      waiting.add(answer)
      res.on('close', () => {
        clearTimeout(timer)
        waiting.delete(answer)
      })
      if (!req.url!.endsWith(`=${control.version}`)) answer()
      return
    }
    if (req.method !== 'POST' || (site && site !== 'same-origin')) return reply(403)
    const evaluated = req.url!.startsWith(PREFIX + 'instrument')
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size <= MAX_BODY) chunks.push(chunk)
    })
    req.on('end', () => {
      if (evaluated) {
        const code = Buffer.concat(chunks).toString('utf8')
        return reply(200, 'text/plain; charset=utf-8', control.instrument && size <= MAX_BODY ? getLoader().evalModule(code) : code)
      }
      reply(204)
      if (size > MAX_BODY) return
      const secure = !!(req.socket as any).encrypted
      deliver(Buffer.concat(chunks).toString('utf8'), { 'x-kunai-via': JSON.stringify({ port: req.socket.localPort, secure, cwd: encodeURIComponent(cwd) }) }, () => {})
    })
  }

  for (const Server of [http.Server, https.Server]) {
    const emit = Server.prototype.emit
    Server.prototype.emit = function (this: any, event: string, ...args: any[]) {
      if (event === 'request') {
        const [req, res] = args as [http.IncomingMessage, http.ServerResponse]
        try {
          if (req.url && req.url.startsWith(PREFIX)) {
            relay(req, res)
            return true
          }
          if (control.instrument || PAGE_RUNTIME.test(req.url ?? '')) getLoader().wrapScript(req, res)
          wrapHtml(req, res, `${PREFIX}client.js${server.registration.network ? '' : '?net=0'}`)
        } catch {}
      }
      return (emit as (...a: any[]) => boolean).call(this, event, ...args)
    } as any
  }
}

try {
  main()
} catch {}
