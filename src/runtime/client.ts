// Runs in the page, before any other script.
import type { Batch, Control, RawEntry, Session } from '../protocol'
import { EVAL_BUNDLE, patchConsole, patchFetch, patchXhr, Queue, sendUncaught } from './capture'
import { Probes } from './probes'

;(() => {
  const w = window as any
  if (w.__kunai) return
  w.__kunai = true

  const script = document.currentScript as HTMLScriptElement | null
  if (!script || !script.src) return
  const endpoint = new URL(script.src)
  const network = endpoint.searchParams.get('net') !== '0'
  endpoint.pathname = endpoint.pathname.replace(/client\.js$/, 'log')
  const url = endpoint.href
  // Gone before a framework hydrates the document.
  if (script.dataset.kunai === 'auto') script.remove()

  const nativeFetch = w.fetch ? w.fetch.bind(w) : undefined
  const random = () => Math.random().toString(36).slice(2)
  let tab = random()
  try {
    tab = sessionStorage.getItem('__kunai') || tab
    sessionStorage.setItem('__kunai', tab)
  } catch {}
  const session: Session = { id: random(), key: `${location.origin}#${tab}`, kind: 'browser', name: location.host || 'page', instrumented: w.__kunaiControl ? true : undefined }

  function scripts(): string[] {
    try {
      const urls = performance.getEntriesByType('resource').map((e) => e.name)
      return urls.filter((u) => u.startsWith(location.origin) && /\.js(\?|$)/.test(u)).slice(-200)
    } catch {
      return []
    }
  }

  const queue = new Queue((entries, dropped) => {
    // eval bundles need the list of scripts to be mapped.
    const evalBundle = entries.some((e) => EVAL_BUNDLE.test(e.stack))
    post({ id: random(), session, entries, dropped, scripts: evalBundle ? scripts() : undefined })
  }, setTimeout.bind(w) as typeof setTimeout)

  function post(batch: Batch, leaving = false): void {
    const body = JSON.stringify(batch)
    try {
      if ((leaving || !nativeFetch) && navigator.sendBeacon && navigator.sendBeacon(url, body)) return
      if (nativeFetch) nativeFetch(url, { method: 'POST', body, headers: { 'content-type': 'text/plain' }, keepalive: body.length < 60000, credentials: 'omit' }).catch(() => {})
    } catch {}
  }

  const send = (e: RawEntry) => queue.push(e)
  // Announces the page, so the previous load's values are cleared even if this one logs nothing.
  post({ id: random(), session, entries: [] })
  patchConsole(console, send)
  if (network) {
    // Dev server plumbing is noise.
    patchFetch(w, send, (u) => /__kunai|\/__nextjs|\/@vite|hot-update|\/_next\/|__webpack_hmr|sockjs/.test(u))
    patchXhr(w, send)
  }
  w.addEventListener('error', (e: ErrorEvent) => {
    if (!e.message) return
    sendUncaught(send, e.error || new Error(e.message), e.filename ? `at ${e.filename}:${e.lineno}:${e.colno || 1}` : '')
  }, true)
  w.addEventListener('unhandledrejection', (e: PromiseRejectionEvent) => sendUncaught(send, e.reason))
  w.addEventListener('pagehide', () => {
    queue.flush()
    sendCoverage()
  })

  // Logpoints and coverage, in the scripts that the dev server sent with probes.
  let timer: ReturnType<typeof setTimeout> | undefined
  const later = setTimeout.bind(w) as typeof setTimeout
  const sendCoverage = () => {
    timer = undefined
    const coverage = probes.take()
    if (coverage.length) post({ id: random(), session, entries: [], coverage })
  }
  const probes = new Probes(send, () => {
    timer ??= later(sendCoverage, 300)
    listen()
  })
  w.__kunaiProbes = probes.make
  let control: Control | undefined = w.__kunaiControl
  if (control) probes.apply(control)

  let listening = false
  /** Asks for the editor's breakpoints. The answer comes when they change. */
  function listen(): void {
    if (listening || !nativeFetch || !control) return
    listening = true
    const again = (ms: number) => later(() => {
      listening = false
      listen()
    }, ms)
    if (document.hidden) return void document.addEventListener('visibilitychange', () => again(0), { once: true })
    nativeFetch(`${endpoint.origin}/__kunai/control?v=${control.version}`, { credentials: 'omit' }).then((r: Response) => r.json()).then((next: Control) => {
      control = next
      probes.apply(next)
      again(50)
    }).catch(() => again(5000))
  }
})()
