import { applyFormat } from './format'
import type { Batch, FileCoverage, Hint, Level, Session, Value, Via } from './protocol'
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
  /** A network request without its query: "GET /api/status". */
  request?: string
  /** The lines that led to the request, nearest first: it is often made by one shared function. */
  callers?: Location[]
  /** The same answer came this many times. */
  times?: number
  /** The number of the last of them, for those who ask what is new. */
  latest?: number
}

/** What a line close to a log gave. 0-based. */
export interface NearValue {
  line: number
  count: number
  /** Which run each value is of, oldest first. */
  values: [number, Value[]][]
  kind: Session['kind']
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

/** A request that comes back within this time, again and again, is polling. */
const POLL_GAP = 20_000
const POLL_TIMES = 4
/** Different answers to keep of one, so that it does not push out the rest. */
const POLL_KEPT = 20
const CALLERS = 3

const answer = (args: Value[]): string => JSON.stringify([args[0]?.t === 'text' ? args[0].v.replace(/ · \d+ ms$/, '').replace(/[?#]\S* → /, ' → ') : args[0], ...args.slice(1)])

/** Every captured log, oldest first. */
export class Store {
  logs: Log[] = []
  paused = false
  preserve = false
  max = 1000
  private nextId = 1
  /** By file, then by session: the server and the page may run the same file. */
  private readonly coverage = new Map<string, Map<string, LineCoverage>>()
  /** The same way, by probe. */
  private readonly hints = new Map<string, Map<string, Map<string, NearValue>>>()
  private readonly sessions = new Map<string, Session>()
  private readonly batches = new Set<string>()
  private readonly polls = new Map<string, { last: number; times: number }>()
  /** Requests to leave out: a part of their URL. */
  ignore: string[] = []
  private readonly listeners = new Set<(quiet: boolean) => void>()
  private last: Promise<void> = Promise.resolve()

  constructor(private readonly resolver: Resolver) {}

  /** "quiet": there is only one more answer to a request that repeats. */
  onChange(listener: (quiet: boolean) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  changed(quiet = false): void {
    for (const listener of this.listeners) listener(quiet)
  }

  private pollKey(log: Log): string {
    return `${log.session.id}|${log.at?.file}:${log.at?.line}|${log.request}`
  }

  /** The name of the request, if the program makes it all the time. */
  polling(log: Log): string | undefined {
    if (!log.request) return undefined
    const key = this.pollKey(log)
    return (this.polls.get(key)?.times ?? 0) >= POLL_TIMES ? key : undefined
  }

  /** Counts a request. True if it is one more of a request that repeats, and the panel has it. */
  private poll(log: Log): boolean {
    const key = this.pollKey(log)
    const known = this.polls.get(key)
    const times = known && log.time - known.last < POLL_GAP ? known.times + 1 : 1
    if (!log.request!.startsWith('GET ')) return false
    const was = this.polling(log)
    this.polls.delete(key)
    this.polls.set(key, { last: log.time, times: was ? POLL_TIMES : times })
    if (this.polls.size > 500) this.polls.delete(this.polls.keys().next().value!)
    if (!was) return false
    const same = this.logs.filter((l) => l.request === log.request && this.pollKey(l) === key)
    const last = same[same.length - 1]
    if (!last) return false
    if (last.level === log.level && answer(last.args) === answer(log.args)) {
      Object.assign(last, { args: log.args, time: log.time, times: (last.times ?? 1) + 1, latest: log.id })
      return true
    }
    if (same.length >= POLL_KEPT) this.logs.splice(this.logs.indexOf(same[0]), 1)
    this.logs.push(log)
    // A failure is news.
    return last.level === log.level
  }

  /** Forgets the requests to leave out. */
  dropIgnored(): void {
    const before = this.logs.length
    this.logs = this.logs.filter((l) => !this.ignored(l.request))
    if (this.logs.length !== before) this.changed()
  }

  private ignored(request: string | undefined): boolean {
    return !!request && this.ignore.some((part) => part && request.includes(part))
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
    let quiet = false
    if (batch.coverage?.length) dirty = this.cover(session, batch.coverage) || dirty
    if (batch.hints?.length && !this.paused) dirty = this.near(session, batch.hints) || dirty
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
        const args = session.language ? entry.args : applyFormat(entry.args)
        const placed = entry.at && this.resolver.workspaceFile(String(entry.at.file))
        const at = placed ? { file: placed, line: Number(entry.at!.line) - 1, column: 0 } : await locate(entry.stack)
        const point = placed ? Number(entry.at!.point) - 1 : undefined
        // Without a line in the workspace, a program's log belongs to a tool. A page's log is still worth listing,
        // unless it is chatter of the dev server or of a library.
        if (!at && (session.kind === 'node' || (entry.level === 'log' && !parseStack(entry.stack).length))) continue
        const trail = entry.method === 'trace' ? await this.resolver.trail(entry.stack, origin) : undefined
        const failure = args.find((a) => a.t === 'error')
        const frames = failure?.t === 'error' && entry.level !== 'network' ? await this.resolver.trail(failure.stack || entry.stack, origin) : undefined
        const log: Log = { id: this.nextId++, level: entry.level, method: entry.method, args, time: entry.time, at, session, trail, frames, point }
        const request = (entry.method === 'fetch' || entry.method === 'xhr') && args[0]?.t === 'text' ? /^(\S+ .*?)(?:[?#].*?)? → /.exec(args[0].v)?.[1] : undefined
        if (request) {
          if (this.ignored(request)) continue
          log.request = request
          const steps = await this.resolver.trail(entry.stack, origin)
          log.callers = steps.map((s) => s.at).filter((c) => c.file !== at?.file || c.line !== at.line).slice(0, CALLERS)
          // In its place among the rest.
          if (added.length) dirty = true
          this.logs.push(...added.splice(0))
          if (this.poll(log)) {
            quiet = true
            continue
          }
          if (this.logs.includes(log)) {
            dirty = true
            continue
          }
        }
        added.push(log)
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
    else if (quiet) this.changed(true)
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
    for (const [file, all] of this.hints) if (all.delete(session.key) && !all.size) this.hints.delete(file)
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

  private near(session: Session, hints: Hint[]): boolean {
    for (const { id, file: name, line, count, values } of hints) {
      const file = this.resolver.workspaceFile(String(name))
      if (!file || !Array.isArray(values)) continue
      let all = this.hints.get(file)
      if (!all) this.hints.set(file, (all = new Map()))
      let known = all.get(session.key)
      if (!known) all.set(session.key, (known = new Map()))
      // Its line may have moved in the editor since.
      if (count) known.set(id, { line: known.get(id)?.line ?? line - 1, count, values, kind: session.kind })
      else known.delete(id)
    }
    return true
  }

  /** The values close to logs of a file, by line. */
  nearValues(file: string): Map<number, NearValue[]> {
    const lines = new Map<number, NearValue[]>()
    for (const one of this.hints.get(file)?.values() ?? []) {
      for (const value of one.values()) if (value.line >= 0) lines.set(value.line, [...(lines.get(value.line) ?? []), value])
    }
    return lines
  }

  filesWithNear(): string[] {
    return [...this.hints.keys()]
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
  uninstrumented(coverage: boolean): boolean {
    return [...this.sessions.values()].some((s) => !s.instrumented && (!s.live || coverage) && (s.kind === 'browser' || !s.pid || isAlive(s.pid)))
  }

  forgetNear(): void {
    if (!this.hints.size) return
    this.hints.clear()
    this.changed()
  }

  clear(): void {
    this.logs = []
    this.hints.clear()
    this.changed()
  }

  /** Keeps the lines right while a file is edited: `removed` lines after `start` became `added` lines. */
  edit(file: string, start: number, startsAtLineStart: boolean, removed: number, added: number): void {
    let dirty = false
    // A line that changed did not give those values.
    for (const known of this.hints.get(file)?.values() ?? []) {
      for (const value of known.values()) {
        if (value.line >= start && value.line <= start + removed && !(startsAtLineStart && value.line === start + removed)) {
          value.line = -1
          dirty = true
        } else if (value.line > start || (value.line === start && startsAtLineStart)) value.line += added - removed
      }
    }
    if (removed === added) return dirty ? this.changed() : undefined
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
      if (log.callers?.some((c) => c.file === file)) {
        log.callers = log.callers.flatMap((c) => {
          const line = c.file === file ? move(c.line) : c.line
          return line === undefined ? [] : [{ ...c, line }]
        })
        dirty = true
      }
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
