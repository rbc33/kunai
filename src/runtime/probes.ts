// The running side of logpoints and coverage, in programs and in pages. Instrumented modules call into this.
import type { Control, FileCoverage, Point, ProbeTable, RawEntry, Value } from '../protocol'
import { captureStack, text } from './capture'
import { serialize } from './serialize'

interface Module {
  t: ProbeTable
  /** How many times each probe ran. */
  n: Uint32Array
  /** 0 off, 1 logs its own value, 2 has a message or a condition of the user, 3 measures time, 4 logs its callers. */
  o: Uint8Array
  /** The line of the logpoint that turned it on. */
  p: Uint32Array
  /** A probe ran for the first time. */
  d(): void
  /** The probe runs in mode 3 or 4. */
  z(i: number): void
  /** Logs a value. */
  v(i: number, value: unknown, names?: true): void
  /** Logs the user's own message, if its condition holds. */
  x(i: number, evaluate: () => [unknown, unknown[]]): void
}

/** Messages with a meaning of their own: "$time" and "$trace", which need nothing compiled in. */
export const special = (p: Point): 'time' | 'trace' | undefined => /^\$(time|trace)\b/.exec(p.message ?? '')?.[1] as 'time' | 'trace' | undefined

const clock = () => (typeof performance !== 'undefined' ? performance.now() : Date.now())

export const sameCustom = (a: Point | undefined, b: Point | undefined): boolean => (a?.message ?? '') === (b?.message ?? '') && (a?.condition ?? '') === (b?.condition ?? '')

/** The pieces of a logpoint message such as "user {user.name}". */
export function messageParts(message: string): { text?: string; code?: string }[] {
  return message.split(/(\{[^{}]+\})/).filter(Boolean).map((part) => (/^\{[^{}]+\}$/.test(part) ? { code: part.slice(1, -1) } : { text: part }))
}

export class Probes {
  private readonly modules = new Map<string, Module>()
  private control: Control = { version: 0, instrument: false, points: {} }
  private readonly dirty = new Set<Module>()
  /** The last timepoint that ran. */
  private mark: { at: number; place: string } | undefined

  constructor(private readonly send: (entry: RawEntry) => void, private readonly later: () => void) {}

  /** Called by a module of the user, once, when its first probe runs. */
  make = (t: ProbeTable): Module => {
    const size = t.l.length
    const log = (i: number, args: Value[]) => {
      const [file, line] = t.l[i]
      this.send({ level: 'log', method: 'logpoint', args, stack: '', time: Date.now(), at: { file: t.f[file], line, point: m.p[i] } })
    }
    const m: Module = {
      t,
      n: new Uint32Array(size),
      o: new Uint8Array(size),
      p: new Uint32Array(size),
      d: () => {
        this.dirty.add(m)
        this.later()
      },
      z: (i) => {
        const [file, line] = t.l[i]
        if (m.o[i] === 4) {
          const stack = captureStack()
          this.send({ level: 'log', method: 'trace', args: [text(t.t[i]?.endsWith('()') ? t.t[i] : 'Trace')], stack, time: Date.now(), at: { file: t.f[file], line, point: m.p[i] } })
          return
        }
        const now = clock()
        const before = this.mark
        const place = `${t.f[file].split(/[\\/]/).pop()}:${line}`
        log(i, [text(before ? `⏱ ${duration(now - before.at)} since ${before.place}` : '⏱ start')])
        // Read again: logging takes time too, and it is not the user's.
        this.mark = { at: clock(), place }
      },
      v: (i, value, names) => {
        if (m.o[i] !== 1) return
        try {
          const label = t.t[i]
          if (names) {
            const all = Object.keys(value as object)
            if (all.length === 1 && !label) return log(i, [text(`${all[0]} =`), serialize((value as any)[all[0]])])
            const shown = serialize(value)
            return log(i, label ? (all.length ? [text(label), shown] : [text(label)]) : [shown])
          }
          log(i, label ? [text(label), serialize(value)] : [serialize(value)])
        } catch {}
      },
      x: (i, evaluate) => {
        if (m.o[i] !== 2) return
        try {
          const [holds, values] = evaluate()
          if (!holds) return
          const message = t.c?.[i]?.message
          if (!message) return log(i, values.map(serialize))
          let next = 0
          log(i, messageParts(message).map((p) => (p.code ? serialize(values[next++]) : text(p.text!.trim()))).filter((v) => v.t !== 'text' || v.v))
        } catch (e) {
          log(i, [text(`Logpoint failed: ${(e as Error)?.message}`)])
        }
      },
    }
    // A hot update runs the file again: its new code takes the place of the old one.
    this.modules.set(t.f.join('|'), m)
    this.arm(m)
    return m
  }

  apply(control: Control): void {
    this.control = control
    if (!Object.values(control.points).some((list) => list.some((p) => special(p) === 'time'))) this.mark = undefined
    for (const m of this.modules.values()) this.arm(m)
  }

  private arm(m: Module): void {
    m.o.fill(0)
    m.t.f.forEach((file, index) => {
      for (const point of this.control.points[file] ?? []) {
        const { ids, whole } = probesAt(m.t, index, point.line)
        const custom = point.message || point.condition
        const kind = special(point)
        if (kind) {
          if (ids.length) this.on(m, ids[0], kind === 'time' ? 3 : 4, point.line)
        } else if (custom) {
          const own = ids.find((i) => sameCustom(m.t.c?.[i], point))
          // Compiled without it: the plain value until the next load, unless a condition would make that too much.
          if (own === undefined && point.condition) continue
          for (const i of own === undefined ? ids : [own]) this.on(m, i, own === undefined ? 1 : 2, point.line)
        } else for (const i of whole ?? ids) this.on(m, i, 1, point.line)
      }
    })
  }

  private on(m: Module, i: number, mode: number, line: number): void {
    m.o[i] = mode
    m.p[i] = line
  }

  /** The coverage of the modules that changed since the last call. */
  take(): FileCoverage[] {
    const all: FileCoverage[] = []
    for (const { t, n } of this.dirty) {
      const files = t.f.map((file) => ({ file, lines: new Map<number, [number, number]>() }))
      t.l.forEach(([file, line], i) => {
        const at = files[file].lines.get(line) ?? [0, 0]
        at[1]++
        if (n[i]) at[0]++
        files[file].lines.set(line, at)
      })
      for (const { file, lines } of files) all.push({ file, lines: [...lines].map(([line, [ran, total]]) => [line, ran, total]) })
    }
    this.dirty.clear()
    return all
  }
}

/**
 * The probes that a logpoint on a line turns on. On the first line of a function or a class of several lines, `whole`
 * has all of its probes. A line in the middle of a statement belongs to that statement.
 */
export function probesAt(t: ProbeTable, file: number, line: number): { ids: number[]; whole?: number[] } {
  // The turns of a callback such as reduce((sum, i) => …) are not the value of its line.
  const small = t.g.filter(([f, start, end]) => f === file && start === end)
  const inner = (i: number) => small.some(([, at, , from, to]) => i >= from && i < to && t.l.some(([f, start], j) => f === file && start === at && (j < from || j >= to)))
  const groups = t.g.filter(([f, start, end]) => f === file && start === line && end > line)
  if (groups.length) {
    const from = Math.min(...groups.map((g) => g[3])), to = Math.max(...groups.map((g) => g[4]))
    const whole: number[] = []
    for (let i = from; i < to; i++) if (!inner(i)) whole.push(i)
    return { ids: [from], whole }
  }
  const ids: number[] = []
  let closest = -1
  t.l.forEach(([f, start, end], i) => {
    if (f !== file) return
    if (inner(i)) return
    if (start === line) ids.push(i)
    else if (start < line && end >= line && (closest < 0 || start >= t.l[closest][1])) closest = i
  })
  if (ids.length || closest < 0) return { ids }
  // A block's own lines hold other statements: only the innermost one that covers the line counts.
  return { ids: [closest] }
}

export function duration(ms: number): string {
  if (ms < 10) return `${ms.toFixed(2)} ms`
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 60000) return `${(ms / 1000).toFixed(2)} s`
  return `${Math.floor(ms / 60000)} min ${Math.round((ms % 60000) / 1000)} s`
}
