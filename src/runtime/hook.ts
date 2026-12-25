// Loaded with `node --require` (or `bun --preload`) in the user's own programs. It must never throw, never keep a
// program alive for long, and do nothing at all outside folders that Kunai knows.
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import nodeModule from 'node:module'
import os from 'node:os'
import path from 'node:path'
import type { Batch, RawEntry, Registration, Session } from '../protocol'
import { EVAL_BUNDLE, patchConsole, patchFetch, Queue, sendUncaught } from './capture'
import { wrapHtml } from './html'

const HOME = path.join(process.env.KUNAI_HOME || os.homedir(), '.kunai')
const PREFIX = '/__kunai/'
const MAX_BODY = 20 * 1024 * 1024
const PACKAGE_MANAGERS = /[\\/](npm|npx|pnpm|pnpx|yarn|corepack|bunx)(-cli)?(\.c?js)?$/

function findServer(cwd: string): { id: string; registration: Registration } | undefined {
  let best: { id: string; registration: Registration } | undefined
  let length = -1
  let names: string[] = []
  try {
    names = fs.readdirSync(path.join(HOME, 'servers'))
  } catch {}
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    try {
      const registration: Registration = JSON.parse(fs.readFileSync(path.join(HOME, 'servers', name), 'utf8'))
      for (const folder of registration.folders) {
        if ((cwd === folder || cwd.startsWith(folder.endsWith(path.sep) ? folder : folder + path.sep)) && folder.length > length) {
          best = { id: name.slice(0, -5), registration }
          length = folder.length
        }
      }
    } catch {}
  }
  return best
}

function main(): void {
  const g = globalThis as any
  if (g.__kunai) return
  g.__kunai = true
  const env = process.env
  // The editor's own processes, when it was started from a prepared terminal.
  if (env.KUNAI_DISABLE || env.VSCODE_ESM_ENTRYPOINT || env.VSCODE_AMD_ENTRYPOINT) return
  const program = process.argv[1] || ''
  if (PACKAGE_MANAGERS.test(program)) return
  const cwd = process.cwd()
  const found = findServer(cwd)
  if (!found) return
  let server = found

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
  const queue = new Queue((entries, dropped) => {
    const batch: Batch = { id: `${sessionId}.${sent++}`, session: describe(), entries, dropped }
    if (entries.some((e) => EVAL_BUNDLE.test(e.stack))) {
      batch.scripts = Object.keys(require.cache).filter((f) => f.startsWith(cwd) && !/[\\/]node_modules[\\/]/.test(f)).slice(-500)
    }
    const body = JSON.stringify(batch)
    if (shortLived && leaveFile(batch.id, body)) return
    pending.set(batch.id, body)
    deliver(body, {}, () => pending.delete(batch.id))
  }, later, shortLived ? 0 : 40)
  const send = (e: RawEntry) => queue.push(e)

  // Nothing asynchronous runs after "exit": what was not delivered is left in a file for the editor.
  process.on('exit', () => {
    queue.flush()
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
      return reply(200, 'text/javascript; charset=utf-8', source)
    }
    const site = req.headers['sec-fetch-site']
    if (req.method !== 'POST' || (site && site !== 'same-origin')) return reply(403)
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size <= MAX_BODY) chunks.push(chunk)
    })
    req.on('end', () => {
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
