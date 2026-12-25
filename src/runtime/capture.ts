import type { Level, RawEntry, Value } from '../protocol'
import { serialize } from './serialize'

/** Frames of webpack's eval devtools, whose code is a string inside another script. */
export const EVAL_BUNDLE = /webpack(-internal)?:\/\//

type Send = (entry: RawEntry) => void
type AnyFn = (...args: any[]) => any

/** The stack of the caller, with more frames than the default 10: frameworks wrap console and fetch deeply. */
export function captureStack(): string {
  const E = Error as ErrorConstructor & { stackTraceLimit?: number }
  const limit = E.stackTraceLimit
  try {
    E.stackTraceLimit = 40
  } catch {}
  const stack = new Error().stack
  try {
    E.stackTraceLimit = limit
  } catch {}
  return typeof stack === 'string' ? stack : ''
}

const LEVELS: Record<string, Level> = {
  log: 'log', info: 'log', debug: 'log', dir: 'log', table: 'log', trace: 'log', group: 'log', groupCollapsed: 'log',
  count: 'log', timeEnd: 'log', timeLog: 'log', warn: 'warn', error: 'error', assert: 'error',
}

export const text = (v: string): Value => ({ t: 'text', v })

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now())

/** Wraps the methods of a console object. The original always runs, with its own arguments and `this`. */
export function patchConsole(target: Console, send: Send): void {
  let busy = false
  const timers = new Map<string, number>()
  const counts = new Map<string, number>()

  function argsOf(method: string, args: unknown[]): Value[] | undefined {
    const label = args.length && args[0] !== undefined ? String(args[0]) : 'default'
    switch (method) {
      case 'assert':
        return args[0] ? undefined : [text('Assertion failed'), ...args.slice(1).map(serialize)]
      case 'count':
        counts.set(label, (counts.get(label) || 0) + 1)
        return [text(`${label}: ${counts.get(label)}`)]
      case 'timeEnd':
      case 'timeLog': {
        const start = timers.get(label)
        if (start === undefined) return undefined
        if (method === 'timeEnd') timers.delete(label)
        return [text(`${label}: ${(now() - start).toFixed(2)} ms`), ...args.slice(1).map(serialize)]
      }
      case 'dir':
      case 'table':
        return args.slice(0, 1).map(serialize)
      default:
        return args.map(serialize)
    }
  }

  const c = target as unknown as Record<string, AnyFn>
  const time = c.time
  if (typeof time === 'function') {
    c.time = function (this: unknown, label?: unknown) {
      timers.set(label === undefined ? 'default' : String(label), now())
      return time.apply(this, arguments as any)
    }
  }
  const countReset = c.countReset
  if (typeof countReset === 'function') {
    c.countReset = function (this: unknown, label?: unknown) {
      counts.delete(label === undefined ? 'default' : String(label))
      return countReset.apply(this, arguments as any)
    }
  }
  for (const method of Object.keys(LEVELS)) {
    const original = c[method]
    if (typeof original !== 'function') continue
    c[method] = function (this: unknown, ...args: unknown[]) {
      // console.trace and console.assert call other methods inside.
      if (busy) return original.apply(this, args)
      busy = true
      try {
        try {
          const values = argsOf(method, args)
          if (values) send({ level: LEVELS[method], method, args: values, stack: captureStack(), time: Date.now() })
        } catch {}
        return original.apply(this, args)
      } finally {
        busy = false
      }
    }
  }
}

export function sendUncaught(send: Send, error: unknown, fallbackStack = ''): void {
  const value = serialize(error)
  send({ level: 'error', method: 'uncaught', args: [value], stack: (value.t === 'error' && value.stack) || fallbackStack, time: Date.now() })
}

const MAX_BODY = 200000

function parseBody(body: string): Value {
  try {
    return serialize(JSON.parse(body))
  } catch {
    return serialize(body)
  }
}

/** The body of a request, without consuming it. */
function sentBody(body: unknown): Value | undefined {
  try {
    if (body === undefined || body === null) return undefined
    if (typeof body === 'string') return body.length <= MAX_BODY ? parseBody(body) : text(`${body.length} characters`)
    const form = typeof FormData !== 'undefined' && body instanceof FormData
    if (form || (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams)) {
      const p: [string, Value][] = []
      ;(body as FormData).forEach((v: any, k: string) => p.push([k, typeof v === 'string' ? serialize(v) : text(`File ${v.name} (${v.size} bytes)`)]))
      return { t: 'object', c: 'Object', p }
    }
    if (typeof Blob !== 'undefined' && body instanceof Blob) return text(`Blob (${body.size} bytes)`)
    if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return text(`${body.byteLength} bytes`)
    return text(Object.prototype.toString.call(body).slice(8, -1))
  } catch {
    return undefined
  }
}

export function networkEntry(method: string, stack: string, started: number, verb: string, url: string, status: number, statusText: string, body?: Value, sent?: Value): RawEntry {
  const ms = Math.round(now() - started)
  const ok = status > 0 && status < 400
  const args = [text(`${verb} ${url} → ${status || 'failed'}${ok || !statusText ? '' : ' ' + statusText} · ${ms} ms`)]
  if (sent) args.push({ t: 'object', c: 'Object', p: body ? [['sent', sent], ['received', body]] : [['sent', sent]] })
  else if (body) args.push(body)
  return { level: ok ? 'network' : 'error', method, args, stack, time: Date.now() }
}

export function patchFetch(scope: any, send: Send, ignore: (url: string) => boolean): void {
  const original: AnyFn = scope.fetch
  if (typeof original !== 'function') return
  const patched = function (this: unknown, input: any, init?: any) {
    let url = ''
    let verb = 'GET'
    try {
      url = typeof input === 'string' ? input : String(input && input.url ? input.url : input)
      verb = String((init && init.method) || (input && typeof input === 'object' && input.method) || 'GET').toUpperCase()
    } catch {}
    if (ignore(url)) return original.apply(this, arguments as any)
    const stack = captureStack()
    const sent = sentBody(init && init.body)
    const started = now()
    const result: Promise<Response> = original.apply(this, arguments as any)
    // A side branch: the caller gets the original promise, so rejections and timing do not change.
    result.then(
      (res) => {
        const report = (body?: Value) => send(networkEntry('fetch', stack, started, verb, url, res.status, res.statusText, body, sent))
        try {
          const type = res.headers.get('content-type') || ''
          const size = Number(res.headers.get('content-length') || 0)
          if (/\bjson\b/.test(type) && !/ndjson|stream/.test(type) && size <= MAX_BODY && !res.bodyUsed) {
            res.clone().text().then((b) => report(b.length <= MAX_BODY ? parseBody(b) : undefined), () => report())
          } else report()
        } catch {
          report()
        }
      },
      (error) => send(networkEntry('fetch', stack, started, verb, url, 0, '', serialize(error), sent)),
    )
    return result
  }
  try {
    Object.defineProperty(patched, 'name', { value: 'fetch' })
    Object.defineProperty(scope, 'fetch', { value: patched, configurable: true, writable: true, enumerable: true })
  } catch {}
}

export function patchXhr(scope: any, send: Send): void {
  const X = scope.XMLHttpRequest
  if (!X || !X.prototype) return
  const open: AnyFn = X.prototype.open
  const sendRequest: AnyFn = X.prototype.send
  const calls = new WeakMap<object, { verb: string; url: string }>()
  X.prototype.open = function (verb: string, url: string) {
    calls.set(this, { verb: String(verb).toUpperCase(), url: String(url) })
    return open.apply(this, arguments as any)
  }
  X.prototype.send = function (data?: unknown) {
    const xhr = this as XMLHttpRequest
    const call = calls.get(xhr)
    if (call) {
      const stack = captureStack()
      const sent = sentBody(data)
      const started = now()
      xhr.addEventListener('loadend', () => {
        let body: Value | undefined
        try {
          if (xhr.responseType === 'json') body = serialize(xhr.response)
          else if ((!xhr.responseType || xhr.responseType === 'text') && /\bjson\b/.test(xhr.getResponseHeader('content-type') || '') && xhr.responseText.length <= MAX_BODY) body = parseBody(xhr.responseText)
        } catch {}
        send(networkEntry('xhr', stack, started, call.verb, call.url, xhr.status, xhr.statusText, body, sent))
      })
    }
    return sendRequest.apply(this, arguments as any)
  }
}

/** Collects entries and hands them over in batches, dropping the excess of a runaway loop. */
export class Queue {
  private entries: RawEntry[] = []
  private dropped = 0
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly flushTo: (entries: RawEntry[], dropped: number) => void, private readonly later: typeof setTimeout, private readonly delay = 40) {}

  push = (entry: RawEntry): void => {
    if (this.entries.length >= 500) {
      // The newest values matter most.
      this.entries.shift()
      this.dropped++
    }
    this.entries.push(entry)
    if (!this.timer) this.timer = this.later(() => this.flush(), this.delay)
  }

  flush(): void {
    this.timer = undefined
    if (!this.entries.length) return
    const { entries, dropped } = this
    this.entries = []
    this.dropped = 0
    this.flushTo(entries, dropped)
  }
}
