// Runs in the graph panel. Values are only ever written as text.
import { children, inline } from '../format'
import type { Value } from '../protocol'

export interface GraphMessage {
  value: Value
  /** Another line or value, and not a new value of the one on screen. */
  fresh: boolean
  label: string
  time: string
  index: number
  count: number
}
export type GraphRequest = { type: 'ready' } | { type: 'step'; by: number } | { type: 'copy'; text: string }

declare function acquireVsCodeApi(): { postMessage(message: GraphRequest): void }

const GAP_X = 56
const GAP_Y = 14
const ROWS = 40
/** Cards opened by default, and at most by "Expand". */
const FIRST_CARDS = 40
const MAX_CARDS = 600

interface Card {
  path: string
  el: HTMLElement
  /** Open children, with the row they hang from. */
  kids: { row: HTMLElement; card: Card }[]
  x: number
  y: number
  w: number
  h: number
}

const vscode = acquireVsCodeApi()
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (text) node.textContent = text
  return node
}
const button = (text: string, title: string, run: () => void) => {
  const b = el('button', '', text)
  b.title = title
  b.setAttribute('aria-label', title)
  b.addEventListener('click', run)
  return b
}

const bar = el('div', 'bar')
const label = el('span', 'label')
const count = el('span', 'count')
const older = button('‹', 'Older value', () => vscode.postMessage({ type: 'step', by: -1 }))
const newer = button('›', 'Newer value', () => vscode.postMessage({ type: 'step', by: 1 }))
const search = el('input')
search.placeholder = 'Search'
search.setAttribute('aria-label', 'Search keys and values')
const zoomLabel = button('100%', 'Actual size', () => zoomTo(1))
bar.append(older, count, newer, label, search,
  button('Expand', 'Open every object', () => { openAll(MAX_CARDS); render(); fit() }),
  button('Collapse', 'Close every object', () => { open.clear(); render(); fit() }),
  button('−', 'Zoom out', () => zoomTo(scale / 1.25)), zoomLabel, button('+', 'Zoom in', () => zoomTo(scale * 1.25)),
  button('Fit', 'Fit to the panel', () => fit()))

const stage = el('div', 'stage')
stage.tabIndex = 0
stage.setAttribute('aria-label', 'Graph')
const world = el('div', 'world')
const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
stage.append(world)
document.body.append(bar, stage)

let current: GraphMessage | undefined
/** Paths of the open values. The root is always open. */
const open = new Set<string>()
/** Paths of the cards that show more rows than the first ones. */
const long = new Set<string>()
let cards = new Map<string, Card>()
let rows = new Map<string, HTMLElement>()
/** Every part of the last value as text, by path, to mark what changed. */
let before: Map<string, string> | undefined
let hits: string[] = []
let hit = -1
let scale = 1
let panX = 0
let panY = 0

const SEP = '\u0000'
const isBox = (v: Value) => children(v).length > 0
const pathOf = (parent: string, name: string) => parent + SEP + name

function title(v: Value): string {
  if (v.t === 'array') return `${v.c}(${v.n})`
  if (v.t === 'map') return `${v.c ?? 'Map'}(${v.n})`
  if (v.t === 'set') return `Set(${v.n})`
  if (v.t === 'error') return `${v.name}: ${v.m}`
  return v.t === 'object' ? v.c : v.t
}

function texts(value: Value): Map<string, string> {
  const all = new Map<string, string>()
  const visit = (path: string, v: Value): void => {
    for (const [name, child] of children(v)) {
      const at = pathOf(path, name)
      all.set(at, inline(child, 2000, true))
      visit(at, child)
    }
  }
  visit('', value)
  return all
}

function kind(v: Value): string {
  if (v.t === 'string') return 'string'
  if (v.t === 'error') return 'error'
  if (v.t !== 'prim') return 'other'
  return /^(true|false)$/.test(v.v) ? 'boolean' : /^-?\d|^NaN$|^-?Infinity$/.test(v.v) ? 'number' : 'other'
}

/** Opens values level by level, so that a wide object does not hide the rest. */
function openAll(limit: number): void {
  if (!current) return
  let level: [string, Value][] = [['', current.value]]
  let left = limit - 1
  while (level.length && left > 0) {
    const next: [string, Value][] = []
    for (const [path, value] of level) {
      const items = children(value)
      items.forEach(([name, child], i) => {
        if (left <= 0 || !isBox(child) || (i >= ROWS && !long.has(path))) return
        const at = pathOf(path, name)
        open.add(at)
        left--
        next.push([at, child])
      })
    }
    level = next
  }
}

function build(path: string, value: Value): Card {
  const card: Card = { path, el: el('div', 'card'), kids: [], x: 0, y: 0, w: 0, h: 0 }
  card.el.append(el('div', 'head', title(value)))
  const items = children(value)
  const shown = long.has(path) ? items : items.slice(0, ROWS)
  for (const [name, child] of shown) {
    const at = pathOf(path, name)
    const box = isBox(child)
    const row = el(box ? 'button' : 'div', 'row')
    const isOpen = box && open.has(at)
    row.append(el('span', 'key', name))
    const text = inline(child, 200, true)
    if (before && before.get(at) !== inline(child, 2000, true)) row.classList.add('changed')
    row.append(el('span', `val ${box ? 'other' : kind(child)}`, isOpen ? title(child) : inline(child, 60, true)))
    row.title = box ? (isOpen ? 'Close' : 'Open') : `${text}\nDouble-click to copy`
    if (box) {
      row.append(el('span', 'size', isOpen ? '▾' : '▸'))
      row.setAttribute('aria-expanded', String(isOpen))
      row.addEventListener('click', () => toggle(at))
    } else row.addEventListener('dblclick', () => vscode.postMessage({ type: 'copy', text: child.t === 'string' ? child.v : text }))
    rows.set(at, row)
    card.el.append(row)
    if (isOpen) card.kids.push({ row, card: build(at, child) })
  }
  if (shown.length < items.length) {
    const more = el('button', 'row', `… ${items.length - shown.length} more`)
    more.addEventListener('click', () => { long.add(path); render() })
    card.el.append(more)
  }
  cards.set(path, card)
  world.append(card.el)
  return card
}

/** Places a card and those that hang from it. Returns the bottom of the group. */
function layout(card: Card, x: number, top: number, columns: number[], depth: number): number {
  card.x = x
  if (!card.kids.length) {
    card.y = top
    return top + card.h
  }
  let y = top
  for (const kid of card.kids) y = layout(kid.card, x + columns[depth] + GAP_X, y, columns, depth + 1) + GAP_Y
  const bottom = y - GAP_Y
  const spare = bottom - top - card.h
  if (spare >= 0) {
    card.y = top + spare / 2
    return bottom
  }
  // Taller than its children: they move to its middle.
  card.y = top
  const shift = (c: Card, by: number): void => {
    c.y += by
    for (const k of c.kids) shift(k.card, by)
  }
  for (const kid of card.kids) shift(kid.card, -spare / 2)
  return top + card.h
}

let root: Card | undefined

function render(): void {
  if (!current) return
  const focused = [...rows].find(([, r]) => r === document.activeElement)?.[0]
  cards = new Map()
  rows = new Map()
  world.replaceChildren(svg)
  root = build('', current.value)
  // One read of every size, after all the writes.
  const columns: number[] = []
  const measure = (card: Card, depth: number): void => {
    card.w = card.el.offsetWidth
    card.h = card.el.offsetHeight
    columns[depth] = Math.max(columns[depth] ?? 0, card.w)
    for (const kid of card.kids) measure(kid.card, depth + 1)
  }
  measure(root, 0)
  layout(root, 0, 0, columns, 0)
  const paths: SVGPathElement[] = []
  for (const card of cards.values()) {
    for (const { row, card: kid } of card.kids) {
      const x1 = card.x + card.w, y1 = card.y + row.offsetTop + row.offsetHeight / 2
      const x2 = kid.x, y2 = kid.y + Math.min(kid.h / 2, 12)
      const mid = (x1 + x2) / 2
      const line = document.createElementNS('http://www.w3.org/2000/svg', 'path')
      line.setAttribute('d', `M${x1} ${y1}C${mid} ${y1} ${mid} ${y2} ${x2} ${y2}`)
      paths.push(line)
    }
  }
  for (const card of cards.values()) {
    card.el.style.left = `${card.x}px`
    card.el.style.top = `${card.y}px`
  }
  svg.replaceChildren(...paths)
  mark()
  if (focused) rows.get(focused)?.focus({ preventScroll: true })
}

/** Opens or closes a value, keeping its row where it is on screen. */
function toggle(path: string): void {
  const was = rows.get(path)!.getBoundingClientRect()
  if (open.has(path)) open.delete(path)
  else open.add(path)
  render()
  const is = rows.get(path)!.getBoundingClientRect()
  panX += was.left - is.left
  panY += was.top - is.top
  move()
}

function move(): void {
  world.style.transform = `translate(${panX}px, ${panY}px) scale(${scale})`
  zoomLabel.textContent = `${Math.round(scale * 100)}%`
}

function zoomTo(next: number, x = stage.clientWidth / 2, y = stage.clientHeight / 2): void {
  next = Math.min(3, Math.max(0.1, next))
  panX = x - ((x - panX) * next) / scale
  panY = y - ((y - panY) * next) / scale
  scale = next
  move()
}

function fit(): void {
  let w = 1, h = 1
  let top = Infinity
  for (const c of cards.values()) {
    w = Math.max(w, c.x + c.w)
    h = Math.max(h, c.y + c.h)
    top = Math.min(top, c.y)
  }
  h -= top
  const pad = 20
  const room = { w: stage.clientWidth - pad * 2, h: stage.clientHeight - pad * 2 }
  // Small enough to see everything, but never too small to read: then it starts at the root.
  scale = Math.max(0.35, Math.min(1, room.w / w, room.h / h))
  panX = pad
  panY = h * scale <= room.h ? pad - top * scale + (room.h - h * scale) / 2 : root ? stage.clientHeight / 2 - (root.y + root.h / 2) * scale : pad
  if (h * scale <= room.h && w * scale <= room.w) panX = pad + (room.w - w * scale) / 2
  move()
}

// --- Search ---------------------------------------------------------------------------------------------------------------

function mark(): void {
  const found = new Set(hits)
  for (const [path, row] of rows) {
    row.classList.toggle('hit', found.has(path))
    row.classList.toggle('now', path === hits[hit])
  }
}

function find(): void {
  hits = []
  hit = -1
  const text = search.value.trim().toLowerCase()
  if (!text || !current) return
  const visit = (path: string, value: Value): void => {
    for (const [name, child] of children(value)) {
      const at = pathOf(path, name)
      const box = isBox(child)
      if (name.toLowerCase().includes(text) || (!box && inline(child, 500, true).toLowerCase().includes(text))) hits.push(at)
      if (box) visit(at, child)
    }
  }
  visit('', current.value)
}

function goTo(index: number): void {
  if (!hits.length) return
  hit = (index + hits.length) % hits.length
  const names = hits[hit].split(SEP)
  // Every value on the way, and all the rows of their cards.
  for (let i = 1; i < names.length; i++) {
    const path = names.slice(0, i).join(SEP)
    if (i > 1) open.add(path)
    if (!rows.has(hits[hit])) long.add(path)
  }
  render()
  const row = rows.get(hits[hit])!.getBoundingClientRect()
  const box = stage.getBoundingClientRect()
  if (scale < 0.7) {
    zoomTo(1, row.left - box.left, row.top - box.top)
    return center()
  }
  center()
}

function center(): void {
  const row = rows.get(hits[hit])!.getBoundingClientRect()
  const box = stage.getBoundingClientRect()
  panX += box.left + box.width / 2 - (row.left + row.width / 2)
  panY += box.top + box.height / 2 - (row.top + row.height / 2)
  move()
}

search.addEventListener('input', () => {
  find()
  if (hits.length) goTo(0)
  else mark()
  search.title = search.value ? `${hits.length} found` : ''
})
search.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') goTo(hit + (e.shiftKey ? -1 : 1))
  if (e.key === 'Escape') {
    search.value = ''
    find()
    mark()
    stage.focus()
  }
})

// --- Moving around ----------------------------------------------------------------------------------------------------------

let drag: { x: number; y: number; id: number; moved: boolean } | undefined
stage.addEventListener('pointerdown', (e) => {
  if (e.button === 0 || e.button === 1) drag = { x: e.clientX, y: e.clientY, id: e.pointerId, moved: false }
})
window.addEventListener('pointermove', (e) => {
  if (!drag || e.pointerId !== drag.id) return
  if (!e.buttons) return void (drag = undefined)
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y
  // A click on a row is not a drag.
  if (!drag.moved && Math.hypot(dx, dy) < 4) return
  drag.moved = true
  stage.classList.add('drag')
  panX += dx
  panY += dy
  drag.x = e.clientX
  drag.y = e.clientY
  move()
})
window.addEventListener('pointerup', () => {
  stage.classList.remove('drag')
  if (drag?.moved) window.addEventListener('click', stop, { capture: true, once: true })
  if (drag?.moved) setTimeout(() => window.removeEventListener('click', stop, { capture: true }), 0)
  drag = undefined
})
const stop = (e: Event) => {
  e.stopPropagation()
  e.preventDefault()
}
stage.addEventListener('wheel', (e) => {
  e.preventDefault()
  const unit = e.deltaMode === 1 ? 16 : 1
  const box = stage.getBoundingClientRect()
  // A pinch arrives as a wheel with ctrlKey. Two fingers move, as in a map or a design tool.
  if (e.ctrlKey || e.metaKey) return zoomTo(scale * Math.exp(-e.deltaY * unit * 0.01), e.clientX - box.left, e.clientY - box.top)
  panX -= (e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX) * unit
  panY -= (e.shiftKey && !e.deltaX ? 0 : e.deltaY) * unit
  move()
}, { passive: false })
stage.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return
  const step: Record<string, [number, number]> = { ArrowLeft: [60, 0], ArrowRight: [-60, 0], ArrowUp: [0, 60], ArrowDown: [0, -60] }
  if (step[e.key]) {
    panX += step[e.key][0]
    panY += step[e.key][1]
    move()
  } else if (e.key === '+' || e.key === '=') zoomTo(scale * 1.25)
  else if (e.key === '-') zoomTo(scale / 1.25)
  else if (e.key === '0') fit()
  else if (e.key === '/') search.focus()
  else return
  e.preventDefault()
})

window.addEventListener('message', (e: MessageEvent<GraphMessage>) => {
  const message = e.data
  if (!message || !message.value) return
  const same = !message.fresh && !!current
  const last = current?.value
  const unchanged = same && JSON.stringify(current!.value) === JSON.stringify(message.value)
  current = message
  label.textContent = [message.time, message.label].filter(Boolean).join(' · ')
  label.title = message.label
  count.textContent = `${message.index}/${message.count}`
  older.disabled = message.index <= 1
  newer.disabled = message.index >= message.count
  for (const e of [older, count, newer]) e.hidden = message.count < 2
  if (unchanged) return
  before = same ? texts(last!) : undefined
  if (!same) {
    open.clear()
    long.clear()
    openAll(FIRST_CARDS)
  }
  find()
  render()
  if (!same) fit()
})
vscode.postMessage({ type: 'ready' })
