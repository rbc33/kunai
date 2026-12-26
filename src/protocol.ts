/** A serialized JavaScript value. `p` holds children and `x` how many more were left out. */
export type Value =
  | { t: 'string'; v: string; x?: number }
  | { t: 'prim'; v: string }
  | { t: 'fn'; v: string }
  | { t: 'text'; v: string }
  | { t: 'object'; c: string; p: [string, Value][]; x?: number }
  | { t: 'array'; c: string; n: number; p: Value[]; x?: number }
  | { t: 'map'; n: number; p: [Value, Value][]; x?: number }
  | { t: 'set'; n: number; p: Value[]; x?: number }
  | { t: 'error'; name: string; m: string; stack: string; p: [string, Value][] }

export type Level = 'log' | 'warn' | 'error' | 'network'

export interface RawEntry {
  level: Level
  /** Console method, "uncaught" or "fetch"/"xhr". */
  method: string
  args: Value[]
  stack: string
  time: number
  /** A logpoint knows its place (1-based), and the line of the breakpoint that asked for it. */
  at?: { file: string; line: number; point: number }
}

export interface Session {
  id: string
  /** The same program or tab across restarts and reloads. */
  key: string
  kind: 'node' | 'browser'
  name: string
  cwd?: string
  pid?: number
  ppid?: number
  /** Started by a tool inside node_modules, such as a test runner's workers. */
  tool?: boolean
  /** Its code has probes. */
  instrumented?: boolean
}

export interface Batch {
  id: string
  session: Session
  entries: RawEntry[]
  dropped?: number
  /** Script URLs loaded by the page, or files loaded by the program, to find code that a bundler wrapped in eval. */
  scripts?: string[]
  coverage?: FileCoverage[]
  /** The source maps (data URLs) of code that ran in eval, by its name in the stacks. */
  evals?: Record<string, string>
}

/** [line, probes that ran, probes], 1-based. */
export interface FileCoverage {
  file: string
  lines: [number, number, number][]
}

/** A breakpoint of the editor that logs. 1-based. */
export interface Point {
  line: number
  /** With {expressions}. Without it, the value of the line. */
  message?: string
  condition?: string
}

/** What the editor asks from running programs. */
export interface Control {
  version: number
  /** Add probes to the code that loads from now on. */
  instrument: boolean
  points: Record<string, Point[]>
}

/** What an instrumented module knows about its probes. */
export interface ProbeTable {
  /** Source files. */
  f: string[]
  /** Per probe: file, first and last line. */
  l: [number, number, number][]
  /** Per probe: what to show before its value. */
  t: Record<number, string>
  /** Functions and classes: file, first and last line, first probe, and the one after the last. */
  g: [number, number, number, number, number][]
  /** Messages and conditions that were compiled in. */
  c?: Record<number, Point>
}

/** Added by the Node hook when it relays a page's batch. */
export interface Via {
  port: number
  secure: boolean
  cwd: string
}

/** ~/.kunai/servers/<id>.json: how a program finds the editor window of its folder. */
export interface Registration {
  port: number
  token: string
  folders: string[]
  network: boolean
  control?: Control
}
