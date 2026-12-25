import { applyFormat } from './format'
import type { Batch, Level, Session, Value, Via } from './protocol'
import type { Location, Resolver, Step } from './resolver'
import { parseStack } from './stack'

export interface Log {
  id: number
  level: Level
  method: string
  args: Value[]
  time: number
  /** Where it was logged, or thrown. Moves when the file is edited. */
  at?: Location
  session: Session
  /** console.trace: the calls that led here. */
  trail?: Step[]
  /** An error's calls in the workspace, innermost first. */
  frames?: Step[]
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Every captured log, oldest first. */
export class Store {
  logs: Log[] = []
  paused = false
  preserve = false
  max = 1000
  private nextId = 1
  private readonly sessions = new Map<string, Session>()
  private readonly batches = new Set<string>()
  private readonly listeners = new Set<() => void>()
  private last: Promise<void> = Promise.resolve()

  constructor(private readonly resolver: Resolver) {}

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  changed(): void {
    for (const listener of this.listeners) listener()
  }

  /** Batches are handled one after another, so logs keep their order while source maps load. */
  add(batch: Batch, via?: Via): Promise<void> {
    if (this.batches.has(batch.id)) return this.last
    this.batches.add(batch.id)
    if (this.batches.size > 2000) this.batches.delete(this.batches.values().next().value!)
    this.last = this.last.then(() => this.process(batch, via)).catch(() => {})
    return this.last
  }

  private async process(batch: Batch, via?: Via): Promise<void> {
    const { session } = batch
    let dirty = this.begin(session)
    if (!this.paused) {
      const origin = { session, via, scripts: batch.scripts }
      const locations = new Map<string, Promise<Location | undefined>>()
      const locate = (stack: string) => {
        let found = locations.get(stack)
        if (!found) locations.set(stack, (found = this.resolver.resolve(stack, origin)))
        return found
      }
      const added: Log[] = []
      for (const entry of batch.entries) {
        const args = applyFormat(entry.args)
        const at = await locate(entry.stack)
        // Without a line in the workspace, a program's log belongs to a tool. A page's log is still worth listing,
        // unless it is chatter of the dev server or of a library.
        if (!at && (session.kind === 'node' || (entry.level === 'log' && !parseStack(entry.stack).length))) continue
        const trail = entry.method === 'trace' ? await this.resolver.trail(entry.stack, origin) : undefined
        const failure = args.find((a) => a.t === 'error')
        const frames = failure?.t === 'error' && entry.level !== 'network' ? await this.resolver.trail(failure.stack || entry.stack, origin) : undefined
        added.push({ id: this.nextId++, level: entry.level, method: entry.method, args, time: entry.time, at, session, trail, frames })
        // console.error(error): also mark the line that threw.
        const error = entry.method === 'uncaught' ? undefined : failure
        if (error?.t === 'error') {
          const thrown = await locate(error.stack)
          if (thrown && (thrown.file !== at?.file || thrown.line !== at.line)) {
            added.push({ id: this.nextId++, level: 'error', method: 'thrown', args: [error], time: entry.time, at: thrown, session, frames })
          }
        }
      }
      if (added.length) {
        dirty = true
        this.logs.push(...added)
        if (this.logs.length > this.max) this.logs.splice(0, this.logs.length - this.max)
      }
    }
    if (dirty) this.changed()
  }

  /** On a restart or reload, forgets the logs of the previous run. */
  private begin(session: Session): boolean {
    const previous = this.sessions.get(session.key)
    if (previous?.id === session.id) return false
    if (previous && previous.kind === 'node') {
      if (previous.pid && isAlive(previous.pid)) return false
      // Workers of one test run share a parent, and their logs belong together.
      if (session.tool && previous.ppid === session.ppid) return false
    }
    this.sessions.set(session.key, session)
    if (!previous || this.preserve) return false
    const before = this.logs.length
    this.logs = this.logs.filter((log) => log.session.key !== session.key)
    return this.logs.length !== before
  }

  clear(): void {
    this.logs = []
    this.changed()
  }

  /** Keeps the lines right while a file is edited: `removed` lines after `start` became `added` lines. */
  edit(file: string, start: number, startsAtLineStart: boolean, removed: number, added: number): void {
    if (removed === added) return
    let dirty = false
    this.logs = this.logs.filter((log) => {
      if (log.at?.file !== file) return true
      const { line } = log.at
      if (line < start || (line === start && !startsAtLineStart)) return true
      if (line >= start + removed) {
        log.at = { ...log.at, line: line + added - removed }
        return (dirty = true)
      }
      if (line - start < (startsAtLineStart ? added : added + 1)) return true
      dirty = true
      return false
    })
    if (dirty) this.changed()
  }
}
