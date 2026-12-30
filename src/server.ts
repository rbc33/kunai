import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { Batch, Control, Registration, Via } from './protocol'

const MAX_BODY = 20 * 1024 * 1024

export const kunaiHome = () => path.join(process.env.KUNAI_HOME || os.homedir(), '.kunai')

/** Writes through a temporary file: programs may be reading the old one right now. */
function writeAtomic(file: string, data: string | Buffer): void {
  const temporary = `${file}.${process.pid}.tmp`
  fs.writeFileSync(temporary, data, { mode: 0o600 })
  fs.renameSync(temporary, file)
}

/**
 * Copies the runtime to a path that survives updates. A `--require` of a missing file would break every Node program
 * of the terminals that are still open.
 */
export function installRuntime(dist: string): { hook: string; mcp: string; python: string } {
  const home = kunaiHome()
  fs.mkdirSync(path.join(home, 'servers'), { recursive: true, mode: 0o700 })
  fs.mkdirSync(path.join(home, 'python'), { recursive: true, mode: 0o700 })
  for (const name of ['hook.cjs', 'client.js', 'mcp.cjs', 'loader.cjs', 'python/kunai_hook.py', 'python/kunai_probes.py', 'python/sitecustomize.py']) {
    const data = fs.readFileSync(path.join(dist, name))
    const target = path.join(home, name)
    if (!fs.existsSync(target) || !fs.readFileSync(target).equals(data)) writeAtomic(target, data)
  }
  return { hook: path.join(home, 'hook.cjs'), mcp: path.join(home, 'mcp.cjs'), python: path.join(home, 'python') }
}

function parseBatch(body: string): Batch | undefined {
  try {
    const batch = JSON.parse(body) as Batch
    const { session } = batch
    const ok = typeof batch.id === 'string' && Array.isArray(batch.entries) && session && typeof session.id === 'string' && typeof session.key === 'string'
    return ok && [batch.coverage, batch.hints].every((list) => list === undefined || Array.isArray(list)) && batch.entries.every((e) => Array.isArray(e.args) && typeof e.stack === 'string') ? batch : undefined
  } catch {
    return undefined
  }
}

/** Receives batches from programs and pages. It listens on this machine only, and every request needs the token. */
export class Server {
  port = 0
  private control: Control = { version: 0, instrument: false, points: {} }
  readonly id: string
  private readonly server = http.createServer((req, res) => this.handle(req, res))
  private readonly file: string
  private readonly spool: string
  private spoolWatcher: fs.FSWatcher | undefined
  private spoolTimer: ReturnType<typeof setInterval> | undefined

  constructor(
    private folders: string[],
    readonly token: string,
    private network: boolean,
    private readonly onBatch: (batch: Batch, via?: Via) => void,
    private readonly onQuery: (tool: string, args: Record<string, unknown>) => Promise<object> = async () => ({}),
  ) {
    this.id = crypto.createHash('sha256').update(folders.join('\n')).digest('hex').slice(0, 16)
    this.file = path.join(kunaiHome(), 'servers', `${this.id}.json`)
    this.spool = path.join(kunaiHome(), 'spool', this.id)
  }

  /** The port depends on the folders, so a copied <script> tag keeps working after a restart. */
  async start(): Promise<void> {
    const preferred = 41000 + (parseInt(this.id.slice(0, 6), 16) % 8000)
    const listen = (port: number) =>
      new Promise<void>((resolve, reject) => {
        this.server.once('error', reject)
        this.server.listen(port, '127.0.0.1', () => {
          this.server.off('error', reject)
          resolve()
        })
      })
    await listen(preferred).catch(() => listen(0))
    this.server.on('error', () => {})
    this.port = (this.server.address() as { port: number }).port
    fs.mkdirSync(this.spool, { recursive: true, mode: 0o700 })
    this.register()
    this.readSpool()
    try {
      this.spoolWatcher = fs.watch(this.spool, () => this.readSpool())
      this.spoolWatcher.on('error', () => {})
    } catch {}
    this.spoolTimer = setInterval(() => this.readSpool(), 2000)
  }

  configure(network: boolean, control: Control): void {
    this.network = network
    this.control = control
    if (this.port) this.register()
  }

  private register(): void {
    const folders = new Set<string>()
    for (const folder of this.folders) {
      folders.add(folder)
      try {
        folders.add(fs.realpathSync(folder))
      } catch {}
    }
    const registration: Registration = { port: this.port, token: this.token, folders: [...folders], network: this.network, control: this.control }
    writeAtomic(this.file, JSON.stringify(registration))
  }

  private readSpool(): void {
    let names: string[] = []
    try {
      names = fs.readdirSync(this.spool)
    } catch {}
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const file = path.join(this.spool, name)
      try {
        const batch = parseBatch(fs.readFileSync(file, 'utf8'))
        fs.unlinkSync(file)
        if (batch) this.onBatch(batch)
      } catch {}
    }
  }

  private authorized(token: string | string[] | null | undefined): boolean {
    if (typeof token !== 'string') return false
    const a = Buffer.from(token), b = Buffer.from(this.token)
    return a.length === b.length && crypto.timingSafeEqual(a, b)
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const reply = (status: number, headers: http.OutgoingHttpHeaders = {}, body?: string) => {
      res.writeHead(status, { 'cache-control': 'no-store', ...headers })
      res.end(body)
    }
    const fromPage = this.authorized(url.searchParams.get('t'))
    const cors: http.OutgoingHttpHeaders = fromPage ? { 'access-control-allow-origin': '*', 'cross-origin-resource-policy': 'cross-origin', 'access-control-allow-private-network': 'true' } : {}
    if (req.method === 'OPTIONS' && fromPage) return reply(204, { ...cors, 'access-control-allow-headers': 'content-type' })
    if (req.method === 'GET' && url.pathname === '/client.js' && fromPage) {
      return reply(200, { ...cors, 'content-type': 'text/javascript; charset=utf-8' }, fs.readFileSync(path.join(kunaiHome(), 'client.js'), 'utf8'))
    }
    const query = url.pathname === '/query'
    const accepted = ((url.pathname === '/batch' || query) && this.authorized(req.headers['x-kunai-token'])) || (url.pathname === '/log' && fromPage)
    if (req.method !== 'POST' || !accepted) {
      req.resume()
      return reply(403)
    }
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size <= MAX_BODY) chunks.push(chunk)
    })
    req.on('error', () => {})
    req.on('end', () => {
      if (query) {
        const send = (answer: object) => reply(200, { 'content-type': 'application/json' }, JSON.stringify(answer))
        let asked: { tool?: string; args?: Record<string, unknown> } = {}
        try {
          asked = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch {}
        if (asked.tool === 'ping') return send({ text: 'ok' })
        this.onQuery(String(asked.tool), asked.args ?? {}).then(send, (e) => send({ text: String(e), isError: true }))
        return
      }
      reply(204, cors)
      const batch = size <= MAX_BODY ? parseBatch(Buffer.concat(chunks).toString('utf8')) : undefined
      if (!batch) return
      let via: Via | undefined
      try {
        const header = req.headers['x-kunai-via']
        if (typeof header === 'string') {
          via = JSON.parse(header)
          via!.cwd = decodeURIComponent(via!.cwd)
        }
      } catch {}
      this.onBatch(batch, via)
    })
  }

  /** The registration stays: programs that are still running find the window again when it comes back. */
  dispose(): void {
    clearInterval(this.spoolTimer)
    this.spoolWatcher?.close()
    this.server.close()
    this.server.closeAllConnections?.()
  }
}
