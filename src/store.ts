import { applyFormat } from './format'
import type { Batch, FileCoverage, Level, Session, Value, Via } from './protocol'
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
  /** The line (0-based) of the logpoint that made it. */
  point?: number
}

/** 0-based line → probes that ran, and probes. */
export type LineCoverage = Map<number, [number, number]>

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Where a line goes when `removed` lines after `start` become `added` lines. Undefined if it is gone. */
export function mover(start: number, startsAtLineStart: boolean, removed: number, added: number): (line: number) => number | undefined {
  return (line) => {
    if (line < start || (line === start && !startsAtLineStart)) return line
    if (line >= start + removed) return line + added - removed
    return line - start < (startsAtLineStart ? added : added + 1) ? line : undefined
  }
}

/** Every captured log, oldest first. */
export class Store {
  logs: Log[] = []
  paused = false
  preserve = false
  max = 1000
  private nextId = 1
  /** By file, then by session: the server and the page may run the same file. */
  private readonly coverage = new Map<string, Map<string, LineCoverage>>()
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
    if (batch.coverage?.length) dirty = this.cover(session, batch.coverage) || dirty
    if (!this.paused) {
      const origin = { session, via, scripts: batch.scripts, evals: batch.evals }
      const locations = new Map<string, Promise<Location | undefined>>()
      const locate = (stack: string) => {
        let found = locations.get(stack)
        if (!found) locations.set(stack, (found = this.resolver.resolve(stack, origin)))
        return found
      }
      const added: Log[] = []
      for (const entry of batch.entries) {
        const args = applyFormat(entry.args)
        const placed = entry.at && this.resolver.workspaceFile(String(entry.at.file))
        const at = placed ? { file: placed, line: Number(entry.at!.line) - 1, column: 0 } : await locate(entry.stack)
        const point = placed ? Number(entry.at!.point) - 1 : undefined
        // Without a line in the workspace, a program's log belongs to a tool. A page's log is still worth listing,
        // unless it is chatter of the dev server or of a library.
        if (!at && (session.kind === 'node' || (entry.level === 'log' && !parseStack(entry.stack).length))) continue
        const trail = entry.method === 'trace' ? await this.resolver.trail(entry.stack, origin) : undefined
        const failure = args.find((a) => a.t === 'error')
        const frames = failure?.t === 'error' && entry.level !== 'network' ? await this.resolver.trail(failure.stack || entry.stack, origin) : undefined
        added.push({ id: this.nextId++, level: entry.level, method: entry.method, args, time: entry.time, at, session, trail, frames, point })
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
    if (!previous) return false
    for (const [file, all] of this.coverage) if (all.delete(session.key) && !all.size) this.coverage.delete(file)
    if (this.preserve) return false
    const before = this.logs.length
    this.logs = this.logs.filter((log) => log.session.key !== session.key)
    return this.logs.length !== before
  }

  private cover(session: Session, files: FileCoverage[]): boolean {
    for (const { file: name, lines } of files) {
      const file = this.resolver.workspaceFile(String(name))
      if (!file || !Array.isArray(lines)) continue
      let all = this.coverage.get(file)
      if (!all) this.coverage.set(file, (all = new Map()))
      all.set(session.key, new Map(lines.map(([line, ran, total]) => [line - 1, [ran, total]])))
    }
    return true
  }

  /** What ran of a file in any of its programs, or undefined if none of them reported it. */
  coverageOf(file: string): LineCoverage | undefined {
    const all = this.coverage.get(file)
    if (!all?.size) return undefined
    const lines: LineCoverage = new Map()
    for (const one of all.values()) {
      for (const [line, [ran, total]] of one) {
        const known = lines.get(line)
        lines.set(line, known ? [Math.max(known[0], ran), Math.max(known[1], total)] : [ran, total])
      }
    }
    return lines
  }

  covered(): string[] {
    return [...this.coverage.keys()]
  }

  /** Forgets the values of logpoints that are gone. */
  keepPoints(has: (file: string, line: number) => boolean): void {
    const before = this.logs.length
    this.logs = this.logs.filter((log) => log.point === undefined || !log.at || has(log.at.file, log.point))
    if (this.logs.length !== before) this.changed()
  }

  /** A program or page that runs without probes. */
  get uninstrumented(): boolean {
    return [...this.sessions.values()].some((s) => !s.instrumented && (s.kind === 'browser' || !s.pid || isAlive(s.pid)))
  }

  clear(): void {
    this.logs = []
    this.changed()
  }

  /** Keeps the lines right while a file is edited: `removed` lines after `start` became `added` lines. */
  edit(file: string, start: number, startsAtLineStart: boolean, removed: number, added: number): void {
    if (removed === added) return
    let dirty = false
    const move = mover(start, startsAtLineStart, removed, added)
    for (const [key, lines] of this.coverage.get(file) ?? []) {
      const moved: LineCoverage = new Map()
      for (const [line, value] of lines) {
        const to = move(line)
        if (to !== undefined) moved.set(to, value)
      }
      this.coverage.get(file)!.set(key, moved)
      dirty = true
    }
    this.logs = this.logs.filter((log) => {
      if (log.at?.file !== file) return true
      if (log.point !== undefined) log.point = move(log.point) ?? log.point
      const to = move(log.at.line)
      if (to === log.at.line) return true
      dirty = true
      if (to === undefined) return false
      log.at = { ...log.at, line: to }
      return true
    })
    if (dirty) this.changed()
  }
}
