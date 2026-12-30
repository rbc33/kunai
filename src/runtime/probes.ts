// The running side of logpoints and coverage, in programs and in pages. Instrumented modules call into this.
import type { Control, FileCoverage, Hint, Point, ProbeTable, RawEntry, Value } from '../protocol'
import { captureStack, text } from './capture'
import { describeHook, outcome, track, type Deps } from './hooks'
import { copy, serialize } from './serialize'

interface Module {
  t: ProbeTable
  /** How many times each probe ran. */
  n: Uint32Array
  /** 0 off, 1 logs its own value, 2 has a message or a condition of the user, 3 measures time, 4 logs its callers, 5 keeps its value for later. */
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
  /** The dependencies that a hook gets. */
  k(h: number, deps: unknown): unknown
  /** The hook returned. */
  j(h: number): void
  /** Which module this is. */
  u: number
  /** Per hook: 0 off, 1 logs why it ran, 5 keeps it for later. Then the line to show it on, and the one of its logpoint. */
  q: [number, number, number][]
  /** Per probe: the innermost function or class of `t.g` that it is in, or -1. */
  s: Int32Array
}

const HINT_VALUES = 5
/** Values that are kept but never seen should cost little. */
const HINT_NODES = 400
const HINT_TIME = 15

interface Kept {
  hint: Omit<Hint, 'values'>
  /** Which run, and its value: as it is if it cannot change, or already copied. */
  values: { run: number; raw?: unknown; args?: Value[] }[]
  describe(raw: unknown): Value[]
  /** Waits for the next delivery. */
  fresh: boolean
}

/** Cannot change after it was seen, so there is no hurry to copy it. */
const fixed = (v: unknown) => v === null || typeof v !== 'object'
const allFixed = (values: any) => {
  for (const key in values) if (!fixed(values[key])) return false
  return true
}
const isEmpty = (values: any) => {
  for (const _ in values) return false
  return true
}

function labelled(label: string | undefined, value: unknown, names?: boolean, nodes?: number): Value[] {
  if (!names) return label ? [text(label), copy(value, nodes)] : [copy(value, nodes)]
  const all = Object.keys(value as object)
  if (all.length === 1 && !label) return [text(`${all[0]} =`), copy((value as any)[all[0]], nodes)]
  const shown = copy(value, nodes)
  return label ? (all.length ? [text(label), shown] : [text(label)]) : [shown]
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

  private modulesMade = 0
  private readonly kept = new Map<string, Kept>()
  private readonly fresh = new Set<Kept>()
  /** Milliseconds that copying values took since the last delivery. */
  private spent = 0

  constructor(private readonly send: (entry: RawEntry) => void, private readonly later: () => void) {}

  /** Called by a module of the user, once, when its first probe runs. */
  make = (t: ProbeTable): Module => {
    const size = t.l.length
    const log = (i: number, args: Value[]) => {
      const [file, line] = t.l[i]
      this.send({ level: 'log', method: 'logpoint', args, stack: '', time: Date.now(), at: { file: t.f[file], line, point: m.p[i] } })
    }
    const hooks: (Deps | undefined)[] = []
    const near: Kept[] = []
    const m: Module = {
      t,
      u: this.modulesMade++,
      q: t.h.map(() => [0, 0, 0]),
      s: Int32Array.from(t.l, (_, i) => innermost(t, i, i + 1)),
      k: (h, given) => {
        const tracked = track(given)
        hooks[h] = tracked?.deps
        return tracked ? tracked.proxy : given
      },
      j: (h) => {
        const deps = hooks[h]
        hooks[h] = undefined
        const result = deps && outcome(deps)
        const [mode, line, point] = m.q[h]
        if (!deps || !result || !mode) return
        try {
          const [i, , , name, names] = t.h[h]
          // Effects do not run on a server.
          if (result === 'first' && /Effect$|Handle$/.test(name) && typeof document === 'undefined') return
          const file = t.f[t.l[i][0]]
          const args = describeHook(name, names, deps, result, mode === 5 ? HINT_NODES : undefined)
          if (!args) return
          if (mode === 5) return this.keep((this.kept.get(`${m.u}:h${h}`) ?? this.start(`${m.u}:h${h}`, file, line, (v) => v as Value[])), true, args)
          this.send({ level: 'log', method: 'logpoint', args, stack: '', time: Date.now(), at: { file, line, point } })
        } catch {}
      },
      n: new Uint32Array(size),
      o: new Uint8Array(size),
      p: new Uint32Array(size),
      d: () => {
        this.dirty.add(m)
        this.later()
      },
      z: (i) => {
        if (m.o[i] === 5) return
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
        const mode = m.o[i]
        if (mode !== 1 && mode !== 5) return
        try {
          const label = t.t[i]
          if (mode === 1) return log(i, labelled(label, value, names))
          // Nothing to see in what a call without a result gave.
          if (names ? isEmpty(value) : value === undefined && (label?.endsWith('→') || t.k.includes(i))) return
          let kept = near[i]
          if (!kept || !kept.hint.count) {
            const [file, line] = t.l[i]
            kept = near[i] = this.start(`${m.u}:${i}`, t.f[file], line, (raw) => labelled(label, raw, names, HINT_NODES))
          }
          this.keep(kept, names ? allFixed(value) : fixed(value), value)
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
    const key = t.f.join('|')
    const old = this.modules.get(key)
    if (old) this.forget((id) => id.startsWith(`${old.u}:`))
    this.modules.set(key, m)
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
    for (const q of m.q) q[0] = 0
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
        } else {
          for (const i of whole ?? ids) this.on(m, i, 1, point.line)
          m.t.h.forEach(([i, start, end], h) => {
            if (m.t.l[i][0] !== index) return
            if (point.line === start || point.line === end) m.q[h] = [1, point.line, point.line]
            else if (whole?.includes(i)) m.q[h] = [1, start, point.line]
          })
        }
      }
    })
    if (this.control.predict) this.predict(m)
    this.forget((id) => {
      const [u, i] = id.split(':')
      return Number(u) === m.u && (i[0] === 'h' ? m.q[Number(i.slice(1))][0] : m.o[Number(i)]) !== 5
    })
  }

  /** Turns on what is around the logs: the functions that they are in, without the other functions in there. */
  private predict(m: Module): void {
    const near = new Set<number>()
    const above = (g: number) => innermost(m.t, m.t.g[g][3], m.t.g[g][4], g)
    const add = (i: number) => {
      for (let g = m.s[i]; ; g = above(g)) {
        near.add(g)
        if (g < 0) return
      }
    }
    m.t.k.forEach(add)
    m.o.forEach((mode, i) => mode && add(i))
    if (!near.size) return
    // What useMemo and useEffect run belongs to its component. The last ones are the outer ones.
    for (const g of [...m.t.b].reverse()) if (near.has(above(g))) near.add(g)
    m.o.forEach((mode, i) => {
      if (!mode && near.has(m.s[i]) && !m.t.x.includes(i)) m.o[i] = 5
    })
    m.t.h.forEach(([i, start], h) => {
      if (!m.q[h][0] && near.has(m.s[i])) m.q[h] = [5, start, 0]
    })
  }

  private start(id: string, file: string, line: number, describe: Kept['describe']): Kept {
    const kept: Kept = { hint: { id, file, line, count: 0 }, values: [], describe, fresh: false }
    this.kept.set(id, kept)
    return kept
  }

  private wait(kept: Kept): void {
    kept.fresh = true
    this.fresh.add(kept)
    this.later()
  }

  /** Runs for every statement around a log, so the common case does as little as it can. */
  private keep(kept: Kept, cheap: boolean, raw: unknown): void {
    const { hint, values } = kept
    const run = ++hint.count
    if (!kept.fresh) this.wait(kept)
    if (!cheap && values.length && this.spent > HINT_TIME) return
    // The oldest one makes room.
    const slot = values.length < HINT_VALUES ? (values[values.length] = { run }) : values.shift()!
    if (values.length < HINT_VALUES && values[values.length - 1] !== slot) values.push(slot)
    slot.run = run
    if (cheap) {
      slot.raw = raw
      slot.args = undefined
      return
    }
    const start = clock()
    slot.raw = undefined
    slot.args = kept.describe(raw)
    this.spent += clock() - start
  }

  private forget(which: (id: string) => boolean): void {
    for (const [id, kept] of this.kept) {
      if (!which(id)) continue
      this.kept.delete(id)
      kept.hint.count = 0
      this.wait(kept)
    }
  }

  /** The values close to logs that are new since the last call. */
  takeHints(): Hint[] {
    const hints = [...this.fresh].map((kept): Hint => {
      kept.fresh = false
      return { ...kept.hint, values: kept.hint.count ? kept.values.map((v) => [v.run, (v.args ??= kept.describe(v.raw))]) : [] }
    })
    this.fresh.clear()
    this.spent = 0
    return hints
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

/** The smallest function or class with the probes from `from` to `to`, other than `not`. */
function innermost(t: ProbeTable, from: number, to: number, not = -1): number {
  let best = -1
  t.g.forEach(([, , , start, end], g) => {
    if (g === not || start > from || end < to) return
    // Of two with the same probes, the first one is inside.
    if (not >= 0 && start === from && end === to && g < not) return
    if (best < 0 || end - start < t.g[best][4] - t.g[best][3]) best = g
  })
  return best
}

export function duration(ms: number): string {
  if (ms < 10) return `${ms.toFixed(2)} ms`
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 60000) return `${(ms / 1000).toFixed(2)} s`
  return `${Math.floor(ms / 60000)} min ${Math.round((ms % 60000) / 1000)} s`
}
