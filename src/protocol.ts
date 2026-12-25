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
}

export interface Batch {
  id: string
  session: Session
  entries: RawEntry[]
  dropped?: number
  /** Script URLs loaded by the page, or files loaded by the program, to find code that a bundler wrapped in eval. */
  scripts?: string[]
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
}
