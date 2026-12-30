import type { Value } from '../protocol'

const MAX_DEPTH = 6
const MAX_ITEMS = 100
const MAX_STRING = 10000
const MAX_NODES = 3000

const toStr = Object.prototype.toString

/** One argument only, for list.map(serialize). */
export const serialize = (value: unknown): Value => copy(value)

/** With at most so many values inside. */
export function copy(value: unknown, nodes = MAX_NODES): Value {
  const seen: unknown[] = []
  let budget = nodes

  function className(o: object): string {
    try {
      const proto = Object.getPrototypeOf(o)
      if (!proto) return 'null'
      const c = proto.constructor
      return typeof c === 'function' && typeof c.name === 'string' ? c.name : 'Object'
    } catch {
      return 'Object'
    }
  }

  function props(o: object, depth: number, skip?: (key: string) => boolean): { p: [string, Value][]; x?: number } {
    let keys: string[] = []
    try {
      keys = Object.keys(o)
    } catch {}
    if (skip) keys = keys.filter((k) => !skip(k))
    const p: [string, Value][] = []
    for (const key of keys) {
      if (p.length >= MAX_ITEMS || budget <= 0) break
      let v: Value
      try {
        // Getters are not run: logging must not have side effects.
        const d = Object.getOwnPropertyDescriptor(o, key)
        v = d && d.get ? { t: 'text', v: '(getter)' } : visit((o as Record<string, unknown>)[key], depth + 1)
      } catch {
        v = { t: 'text', v: '(unreadable)' }
      }
      p.push([key, v])
    }
    return keys.length > p.length ? { p, x: keys.length - p.length } : { p }
  }

  function list(o: ArrayLike<unknown>, length: number, depth: number): { p: Value[]; x?: number } {
    const p: Value[] = []
    while (p.length < length && p.length < MAX_ITEMS && budget > 0) {
      const i = p.length
      p.push(i in o ? visit(o[i], depth + 1) : { t: 'text', v: 'empty' })
    }
    return length > p.length ? { p, x: length - p.length } : { p }
  }

  function visit(v: unknown, depth: number): Value {
    budget--
    if (v === null) return { t: 'prim', v: 'null' }
    switch (typeof v) {
      case 'string':
        return v.length > MAX_STRING ? { t: 'string', v: v.slice(0, MAX_STRING), x: v.length - MAX_STRING } : { t: 'string', v }
      case 'number':
        return { t: 'prim', v: Object.is(v, -0) ? '-0' : String(v) }
      case 'bigint':
        return { t: 'prim', v: v + 'n' }
      case 'boolean':
      case 'undefined':
      case 'symbol':
        return { t: 'prim', v: String(v) }
      case 'function': {
        let name = ''
        let isClass = false
        try {
          name = String(v.name || '')
          isClass = /^class\b/.test(Function.prototype.toString.call(v))
        } catch {}
        return { t: 'fn', v: `${isClass ? 'class' : 'ƒ'} ${name || '(anonymous)'}` }
      }
    }
    const o = v as object
    if (seen.indexOf(o) >= 0) return { t: 'text', v: '[Circular]' }
    const tag = toStr.call(o)
    if (o instanceof Error || tag === '[object Error]' || tag === '[object DOMException]') {
      const e = o as Error & { cause?: unknown }
      seen.push(o)
      const { p } = depth < MAX_DEPTH ? props(o, depth, (k) => k === 'stack' || k === 'message' || k === 'name') : { p: [] }
      if (e.cause !== undefined && !p.some(([k]) => k === 'cause') && depth < MAX_DEPTH) p.push(['cause', visit(e.cause, depth + 1)])
      seen.pop()
      return { t: 'error', name: String(e.name || 'Error'), m: String(e.message), stack: typeof e.stack === 'string' ? e.stack : '', p }
    }
    if (tag === '[object Date]') return { t: 'prim', v: isNaN(+(o as Date)) ? 'Invalid Date' : (o as Date).toISOString() }
    if (tag === '[object RegExp]') return { t: 'prim', v: String(o) }
    if (tag === '[object Promise]') return { t: 'text', v: 'Promise {…}' }
    if (tag === '[object WeakMap]' || tag === '[object WeakSet]' || tag === '[object WeakRef]') return { t: 'text', v: tag.slice(8, -1) }
    if (tag === '[object ArrayBuffer]') return { t: 'text', v: `ArrayBuffer(${(o as ArrayBuffer).byteLength})` }
    if (typeof Node !== 'undefined' && o instanceof Node) {
      const el = o as Element
      if (el.nodeType !== 1) return { t: 'text', v: el.nodeName }
      const html = (el.cloneNode(false) as Element).outerHTML
      return { t: 'text', v: html.length > 300 ? html.slice(0, 300) + '…' : html }
    }
    if (typeof window !== 'undefined' && o === window) return { t: 'text', v: 'Window' }
    const array = Array.isArray(o)
    const kind = (o as { $$typeof?: unknown }).$$typeof
    if (typeof kind === 'symbol' && /^react\..*element$/.test(kind.description ?? '') && depth < MAX_DEPTH) {
      // An element holds React's whole tree. Its type and props are what the user wrote.
      const { type, key, props: given } = o as { type?: any; key?: unknown; props?: object }
      const name = typeof type === 'string' ? type : type?.displayName || type?.name || type?.type?.name || (typeof type === 'symbol' ? 'Fragment' : 'Component')
      seen.push(o)
      const shown = props(given ?? {}, depth)
      seen.pop()
      if (key !== null && key !== undefined) shown.p.unshift(['key', { t: 'string', v: String(key) }])
      return { t: 'object', c: `<${name}>`, ...shown }
    }
    // The same for Vue. It warns when someone lists the keys of a component.
    try {
      const { __v_isVNode: isVNode, type, props: given, children } = o as { __v_isVNode?: boolean; type?: any; props?: object; children?: unknown }
      if (isVNode === true && depth < MAX_DEPTH) {
        const name = typeof type === 'string' ? type : type?.name || type?.__name || (typeof type === 'symbol' ? type.description?.replace(/^v-/, '') : '') || 'Component'
        seen.push(o)
        const shown = props(given ?? {}, depth)
        if (typeof children === 'string' || Array.isArray(children)) shown.p.push(['children', visit(children, depth + 1)])
        seen.pop()
        return { t: 'object', c: `<${name}>`, ...shown }
      }
      if ('$el' in o && '$props' in o && '$options' in o) return { t: 'text', v: `<${(o as any).$options?.name || (o as any).$options?.__name || 'Component'}> instance` }
    } catch {}
    const c = className(o)
    if (depth >= MAX_DEPTH || budget <= 0) return { t: 'text', v: array ? `Array(${(o as unknown[]).length})` : `${c} {…}` }
    seen.push(o)
    try {
      if (o instanceof Map) {
        const p: [Value, Value][] = []
        for (const [k, val] of o) {
          if (p.length >= MAX_ITEMS || budget <= 0) break
          p.push([visit(k, depth + 1), visit(val, depth + 1)])
        }
        return { t: 'map', n: o.size, p, x: o.size - p.length || undefined }
      }
      if (o instanceof Set) {
        const items: unknown[] = []
        for (const item of o) if (items.push(item) >= MAX_ITEMS) break
        const { p } = list(items, items.length, depth)
        return { t: 'set', n: o.size, p, x: o.size - p.length || undefined }
      }
      if (array || (ArrayBuffer.isView(o) && !(o instanceof DataView))) {
        const a = o as unknown as ArrayLike<unknown>
        return { t: 'array', c, n: a.length, ...list(a, a.length, depth) }
      }
      return { t: 'object', c, ...props(o, depth) }
    } finally {
      seen.pop()
    }
  }

  try {
    return visit(value, 0)
  } catch {
    return { t: 'text', v: '(unserializable)' }
  }
}
