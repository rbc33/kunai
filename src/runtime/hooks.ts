// Tells which dependency made a React hook run again. React keeps the dependencies of the last run and compares the new
// ones with them, so an array that notices who reads it learns what it is compared with. No hook is added to the
// component, and React gets the same values.
import type { Value } from '../protocol'
import { text } from './capture'
import { copy } from './serialize'

export interface Deps {
  raw: unknown[]
  order: number
  before?: Deps
  /** React has looked at it. On the first render of a component it does not. */
  seen: boolean
  /** The run of synchronous code that it was made in. */
  turn: object
  /** Compared with a render of the same turn that already told why it ran: StrictMode renders twice. */
  again?: boolean
  /** Known since the innermost hook returned. */
  done?: { result: Outcome }
}

type Outcome = 'first' | Change[] | undefined

export type Change = [index: number, before: unknown, after: unknown]

const known = new WeakMap<object, Deps>()
let count = 0
let reading: Deps | undefined
let turn: object | undefined

function thisTurn(): object {
  if (turn) return turn
  void Promise.resolve().then(() => (turn = undefined))
  return (turn = {})
}

/** React reads next[i], then previous[i]. */
function read(deps: Deps, key: PropertyKey): void {
  if (deps.done) {
    // What the next render is compared with.
    if (reading && reading.order > deps.order && !reading.before) reading.before = deps
    reading = undefined
    return
  }
  deps.seen = true
  if (typeof key !== 'string' || !(key >= '0' && key <= '9999999')) return
  if (reading && reading.order > deps.order && !reading.before) {
    reading.before = deps
    reading = undefined
  } else reading = deps.before ? undefined : deps
}

export function track(given: unknown): { deps: Deps; proxy: unknown } | undefined {
  if (!Array.isArray(given)) return undefined
  // The user's own hook passes on what it got.
  const same = known.get(given)
  if (same) return { deps: same, proxy: given }
  const deps: Deps = { raw: given, order: ++count, seen: false, turn: thisTurn() }
  const proxy = new Proxy(given, {
    get(target, key) {
      read(deps, key)
      return Reflect.get(target, key)
    },
  })
  known.set(proxy, deps)
  return { deps, proxy }
}

/** After the hook returned: its first run, what changed, or undefined if nothing did or nobody can tell. */
export function outcome(deps: Deps): Outcome {
  return (deps.done ??= { result: find(deps) }).result
}

function find(deps: Deps): Outcome {
  const { before, raw, seen } = deps
  // Not one more link: every render would stay in memory.
  deps.before = undefined
  if (reading === deps) reading = undefined
  if (!seen) return 'first'
  if (!before) return undefined
  deps.again = before.turn === deps.turn && !!before.done?.result
  const changes = raw.flatMap((after, i): Change[] => (Object.is(after, before.raw[i]) ? [] : [[i, before.raw[i], after]]))
  return changes.length ? changes : undefined
}

const shown = (value: unknown, nodes?: number): Value => {
  const v = copy(value, nodes)
  return v.t === 'string' ? text(`'${v.v.length > 200 ? `${v.v.slice(0, 200)}…` : v.v}'`) : v
}

export const HOOK_MARK = '↻'

export function describeHook(hook: string, names: string[] | null, deps: Deps, result: 'first' | Change[], nodes?: number): Value[] | undefined {
  const name = (i: number) => names?.[i] ?? `dependency ${i + 1}`
  if (result === 'first') {
    const all: Value = { t: 'object', c: 'Object', p: deps.raw.map((v, i) => [name(i), copy(v, nodes)]) }
    return [text(`${HOOK_MARK} ${hook} · first render`), ...(deps.raw.length ? [all] : [])]
  }
  let news = false
  const parts = result.flatMap(([i, before, after]): Value[] => {
    const a = shown(before, nodes), b = shown(after, nodes)
    if (a.t === 'fn' && b.t === 'fn') return [text(`· ${name(i)} is a new function`)]
    // The usual surprise: made again in every render.
    if ('p' in a && a.t === b.t && JSON.stringify(a) === JSON.stringify(b)) return [text(`· ${name(i)} is a new ${a.t === 'object' ? 'object' : a.t} with the same content`), b]
    news = true
    return [text(`· ${name(i)}`), a, text('→'), b]
  })
  return news || !deps.again ? [text(`${HOOK_MARK} ${hook}`), ...parts] : undefined
}
