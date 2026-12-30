import path from 'node:path'
import { children, inlineLog, pretty, prettyArgs, prettyLog } from './format'
import type { Value } from './protocol'
import type { Step } from './resolver'
import type { Log, Store } from './store'

export interface Answer {
  text: string
  isError?: boolean
}

type Args = Record<string, unknown>

const MAX_TEXT = 30000
const fail = (text: string): Answer => ({ text, isError: true })
const cut = (text: string): string => (text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n… cut at ${MAX_TEXT} characters. Ask for a part with "path".` : text)

/** Answers an agent's tool call about the logs of this window. */
export class Queries {
  constructor(private readonly store: Store, private readonly roots: () => string[]) {}

  async answer(tool: string, args: Args): Promise<Answer> {
    switch (tool) {
      case 'get_logs':
        return this.logs(args)
      case 'get_value':
        return this.value(args)
      case 'get_coverage':
        return this.coverage(args)
      case 'get_nearby_values':
        return this.near(args)
      case 'wait_for_logs':
        return this.wait(args)
      case 'clear_logs': {
        const count = this.store.logs.length
        this.store.clear()
        return { text: `Cleared ${count} logs.` }
      }
      default:
        return fail(`Unknown tool: ${tool}`)
    }
  }

  private name(file: string): string {
    const root = this.roots().find((r) => file.startsWith(r + path.sep))
    return root ? path.relative(root, file) : file
  }

  private step = ({ name, at }: Step): string => `    at ${name} (${this.name(at.file)}:${at.line + 1})`

  private filter(args: Args): (log: Log) => boolean {
    const level = typeof args.level === 'string' ? args.level : undefined
    const file = typeof args.file === 'string' && args.file ? path.normalize(args.file).replace(/^\.[\\/]/, '') : undefined
    const line = args.line === undefined ? undefined : Number(args.line)
    const search = typeof args.search === 'string' ? args.search.toLowerCase() : ''
    const after = args.after === undefined ? 0 : Number(args.after)
    return (log) => {
      if ((log.latest ?? log.id) <= after || (level && log.level !== level)) return false
      if (file && !(log.at && (log.at.file === file || log.at.file.endsWith(path.sep + file)))) return false
      if (line !== undefined && log.at?.line !== line - 1) return false
      return !search || prettyLog(log).toLowerCase().includes(search)
    }
  }

  private row(log: Log, times: number): string {
    const where = log.at ? `${this.name(log.at.file)}:${log.at.line + 1}` : '(no source line)'
    const kind = log.method === 'uncaught' ? 'uncaught error' : log.method === 'thrown' ? 'error thrown here' : log.level
    const head = `#${log.id} ${new Date(log.time).toTimeString().slice(0, 8)} ${log.session.kind} ${kind} ${where}${times > 1 ? ` ×${times}` : ''}  ${inlineLog(log, 400)}`
    return log.frames?.length ? `${head}\n${log.frames.slice(0, 8).map(this.step).join('\n')}` : head
  }

  private list(logs: Log[], limit: number): string {
    const rows: { log: Log; times: number; key: string }[] = []
    for (const log of logs) {
      const key = `${log.level}|${log.at?.file}:${log.at?.line}|${inlineLog(log, 400)}`
      const last = rows[rows.length - 1]
      if (last?.key === key) rows[rows.length - 1] = { log, times: last.times + 1, key }
      else rows.push({ log, times: 1, key })
    }
    const shown = rows.slice(-limit)
    const hidden = rows.length - shown.length
    return cut([hidden ? `(${hidden} older ones not shown)` : '', ...shown.map((r) => this.row(r.log, r.times))].filter(Boolean).join('\n'))
  }

  private limit(args: Args): number {
    return Math.min(200, Math.max(1, Math.floor(Number(args.limit) || 30)))
  }

  private newest(): number {
    return this.store.logs.reduce((n, l) => Math.max(n, l.latest ?? l.id), 0)
  }

  private logs(args: Args): Answer {
    const found = this.store.logs.filter(this.filter(args))
    const end = `\nLast log: #${this.newest()}${this.store.paused ? '\nCapture is paused in the editor.' : ''}`
    if (found.length) return { text: this.list(found, this.limit(args)) + end }
    if (this.store.logs.length) return { text: `None of the ${this.store.logs.length} logs match.${end}` }
    return { text: `No logs yet. A program is seen when it is started from a terminal of the editor, or with NODE_OPTIONS="--require ~/.kunai/hook.cjs".${end}` }
  }

  private value(args: Args): Answer {
    const log = this.store.logs.find((l) => l.id === Number(args.id))
    if (!log) return fail(`There is no log #${args.id}. It may be from before a restart of the program: call get_logs again.`)
    const steps = typeof args.path === 'string' ? args.path.split(/[.[\]]+/).filter(Boolean).map((s) => s.replace(/^(['"])(.*)\1$/, '$2')) : []
    if (!steps.length) {
      const frames = log.frames?.length ? `\nIn your code:\n${log.frames.map(this.step).join('\n')}` : ''
      return { text: cut(prettyLog(log) + frames) }
    }
    // A path starts at the logged object, or at the number of an argument.
    const starts: Value[] = [...log.args, { t: 'object', c: 'Arguments', p: log.args.map((a, i) => [String(i), a]) }]
    // The keys where the closest attempt got stuck.
    let options: string[] = []
    let reached = -1
    for (const start of starts) {
      let value: Value | undefined = start
      for (const [depth, step] of steps.entries()) {
        const items: [string, Value][] = children(value)
        const next: Value | undefined = items.find(([k]) => k === step || k === `'${step}'`)?.[1]
        if (!next && items.length && depth > reached) {
          reached = depth
          options = items.map(([k]) => k)
        }
        value = next
        if (!value) break
      }
      if (value) return { text: cut(pretty(value)) }
    }
    return fail(`#${log.id} has nothing at "${args.path}".${options.length ? ` Keys there: ${options.slice(0, 40).join(', ')}` : ''}`)
  }

  private near(args: Args): Answer {
    const files = this.store.filesWithNear().filter((f) => this.store.nearValues(f).size)
    const file = files.find((f) => f === args.file || f.endsWith(path.sep + path.normalize(String(args.file)).replace(/^\.[\\/]/, '')))
    if (!file) return fail(`No nearby values in ${args.file}. ${files.length ? `There are in: ${files.slice(0, 50).map((f) => this.name(f)).join(', ')}` : 'The user has to turn them on (Kunai: Toggle Predictive Logging) and restart the program, or reload the page. They exist only in functions that call console or have a logpoint.'}`)
    const line = args.line === undefined ? undefined : Number(args.line) - 1
    const rows = [...this.store.nearValues(file)].filter(([l]) => line === undefined || l === line).sort((a, b) => a[0] - b[0]).flatMap(([l, all]) =>
      all.map(({ values, count }) => {
        const shown = line === undefined ? values.slice(-1) : values
        const text = shown.map(([run, v]) => `${run < count || shown.length > 1 ? `(run ${run} of ${count}) ` : ''}${line === undefined ? inlineLog({ method: 'log', args: v }, 300) : prettyArgs(v)}`)
        return `${l + 1}: ${text.join('\n    ')}`
      }),
    )
    return rows.length ? { text: cut(`${this.name(file)}\n${rows.join('\n')}`) } : fail(`No nearby value on line ${args.line} of ${this.name(file)}.`)
  }

  private coverage(args: Args): Answer {
    const file = this.store.covered().find((f) => f === args.file || f.endsWith(path.sep + path.normalize(String(args.file)).replace(/^\.[\\/]/, '')))
    const lines = file && this.store.coverageOf(file)
    if (!lines) {
      const known = this.store.covered().map((f) => this.name(f))
      return fail(`No coverage of ${args.file}. ${known.length ? `There is for: ${known.slice(0, 50).join(', ')}` : 'The user has to turn it on (Kunai: Toggle Coverage) and restart the program, or reload the page.'}`)
    }
    const all = [...lines].sort((a, b) => a[0] - b[0])
    const pick = (test: (ran: number, total: number) => boolean) => ranges(all.filter(([, [r, t]]) => test(r, t)).map(([l]) => l + 1), all.map(([l]) => l + 1))
    const ran = all.reduce((n, [, [r]]) => n + r, 0), total = all.reduce((n, [, [, t]]) => n + t, 0)
    return { text: `${this.name(file!)}: ${ran} of ${total} statements have run since the program started.\nNever ran, lines: ${pick((r) => r === 0) || 'none'}\nPartly ran, lines: ${pick((r, t) => r > 0 && r < t) || 'none'}` }
  }

  private wait(args: Args): Promise<Answer> {
    const seconds = Math.min(60, Math.max(1, Number(args.timeout_seconds) || 20))
    // Without "after", only what happens from now on counts.
    const matches = this.filter({ ...args, after: args.after ?? this.newest() })
    const find = () => this.store.logs.filter(matches)
    return new Promise((resolve) => {
      let settle: ReturnType<typeof setTimeout> | undefined
      const finish = () => {
        clearTimeout(settle)
        clearTimeout(end)
        stop()
        const found = find()
        const last = `\nLast log: #${this.newest()}`
        resolve({ text: found.length ? this.list(found, this.limit(args)) + last : `Nothing matched in ${seconds} seconds.${last}` })
      }
      // One log rarely comes alone: a short pause takes in the rest.
      const check = () => {
        if (find().length) settle ??= setTimeout(finish, 400)
      }
      const stop = this.store.onChange(check)
      const end = setTimeout(finish, seconds * 1000)
      check()
    })
  }
}

/** "3-5, 9": lines without a statement in between do not split a range. */
function ranges(picked: number[], all: number[]): string {
  const out: [number, number][] = []
  for (const line of picked) {
    const last = out[out.length - 1]
    if (last && all.indexOf(line) === all.indexOf(last[1]) + 1) last[1] = line
    else out.push([line, line])
  }
  return out.map(([a, b]) => (a === b ? String(a) : `${a}-${b}`)).join(', ')
}
