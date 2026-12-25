import crypto from 'node:crypto'
import * as vscode from 'vscode'
import { children, inlineLog, place } from './format'
import type { Value } from './protocol'
import type { GraphMessage, GraphRequest } from './runtime/graph-view'
import type { Log, Store } from './store'

const isContainer = (v: Value) => children(v).length > 0

/** What to draw of a log: its only object, or all of its arguments. */
export function graphValue(args: Value[]): Value | undefined {
  const containers = args.filter(isContainer)
  if (!containers.length) return undefined
  return containers.length === 1 ? containers[0] : { t: 'object', c: 'Arguments', p: args.map((a, i) => [String(i), a]) }
}

/** A side panel that draws a value as a graph and follows the line that logged it. */
export class GraphPanel implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined
  private ready = false
  /** The log on screen, or a part of one from the tree. */
  private shown: { log?: Log; value?: Value; title: string } | undefined
  /** Follows new values until the user goes back to an older one. */
  private follow = true
  private readonly unsubscribe: () => void
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly store: Store, private readonly dist: vscode.Uri) {
    this.unsubscribe = store.onChange(() => {
      if (!this.panel || !this.shown?.log) return
      this.timer ??= setTimeout(() => {
        this.timer = undefined
        this.update()
      }, 120)
    })
  }

  showLog(log: Log): void {
    if (!graphValue(log.args)) {
      void vscode.window.showInformationMessage('Kunai: this log has no object to draw.')
      return
    }
    this.shown = { log, title: log.at ? place({ name: '', at: log.at }) : log.session.name }
    const siblings = this.siblings(log)
    this.follow = siblings[siblings.length - 1] === log
    this.open()
  }

  showValue(name: string, value: Value): void {
    this.shown = { value, title: name }
    this.open()
  }

  /** The drawable values of the same line, oldest first. */
  private siblings(log: Log): Log[] {
    const { at } = log
    if (!at) return [log]
    return this.store.logs.filter((l) => l.at?.file === at.file && l.at.line === at.line && l.level === log.level && graphValue(l.args))
  }

  private open(): void {
    if (this.panel) {
      this.panel.reveal(undefined, true)
      return this.send(true)
    }
    const panel = vscode.window.createWebviewPanel('kunai.graph', 'Kunai Graph', { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true }, { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [this.dist] })
    this.panel = panel
    this.ready = false
    panel.onDidDispose(() => {
      this.panel = undefined
      this.shown = undefined
    })
    panel.webview.onDidReceiveMessage((message: GraphRequest) => {
      if (message.type === 'ready') {
        this.ready = true
        this.send(true)
      } else if (message.type === 'step') this.step(message.by)
      else if (message.type === 'copy') void vscode.env.clipboard.writeText(message.text)
    })
    const nonce = crypto.randomBytes(16).toString('base64')
    const script = panel.webview.asWebviewUri(vscode.Uri.joinPath(this.dist, 'graph.js'))
    panel.webview.html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
<title>Kunai Graph</title><style nonce="${nonce}">${CSS}</style></head>
<body><script nonce="${nonce}" src="${script}"></script></body></html>`
  }

  private step(by: number): void {
    const log = this.shown?.log
    if (!log) return
    const all = this.siblings(log)
    const next = all[all.indexOf(log) + by]
    if (!next) return
    this.shown = { ...this.shown!, log: next }
    this.follow = next === all[all.length - 1]
    this.send(false)
  }

  private update(): void {
    const log = this.shown?.log
    if (!log) return
    const all = this.siblings(log)
    // After a restart the old log is gone, and the line's new value takes its place.
    if (all.length && (this.follow || !all.includes(log))) {
      this.shown = { ...this.shown!, log: all[all.length - 1] }
      this.follow = true
    }
    this.send(false)
  }

  private send(fresh: boolean): void {
    if (!this.panel || !this.ready || !this.shown) return
    const { log, title } = this.shown
    const value = log ? graphValue(log.args) : this.shown.value
    if (!value) return
    const all = log ? this.siblings(log) : []
    const index = log ? all.indexOf(log) : -1
    this.panel.title = `Graph: ${title}`
    const message: GraphMessage = {
      value,
      fresh,
      label: log ? inlineLog(log, 80) : title,
      time: log ? new Date(log.time).toLocaleTimeString() : '',
      index: index < 0 ? 1 : index + 1,
      count: Math.max(1, all.length),
    }
    void this.panel.webview.postMessage(message)
  }

  dispose(): void {
    clearTimeout(this.timer)
    this.unsubscribe()
    this.panel?.dispose()
  }
}

const CSS = `
html, body { height: 100%; margin: 0; padding: 0; overflow: hidden; }
body { display: flex; flex-direction: column; color: var(--vscode-foreground); background: var(--vscode-editor-background); font: var(--vscode-font-size, 13px) var(--vscode-font-family, sans-serif); }
.bar { display: flex; align-items: center; gap: 2px; padding: 6px 8px; border-bottom: 1px solid var(--vscode-panel-border, #8884); flex-wrap: wrap; }
.label { flex: 1 1 60px; min-width: 0; margin: 0 6px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; opacity: .85; }
.count { font-variant-numeric: tabular-nums; white-space: nowrap; }
.bar button { color: inherit; background: transparent; border: 1px solid transparent; border-radius: 4px; padding: 3px 6px; font: inherit; white-space: nowrap; cursor: pointer; }
.bar button:hover:not(:disabled) { background: var(--vscode-toolbar-hoverBackground, #8883); }
.bar button:disabled { opacity: .35; cursor: default; }
button:focus-visible, input:focus-visible, .stage:focus-visible { outline: 1px solid var(--vscode-focusBorder, #08f); outline-offset: -1px; }
.bar input { width: 100px; margin: 0 4px; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, #8884); border-radius: 4px; padding: 3px 7px; font: inherit; }
.stage { position: relative; flex: 1; overflow: hidden; cursor: grab; touch-action: none; }
.stage.drag { cursor: grabbing; user-select: none; -webkit-user-select: none; }
.world { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
.world svg { position: absolute; left: 0; top: 0; overflow: visible; pointer-events: none; }
.world path { fill: none; stroke: var(--vscode-editorIndentGuide-activeBackground1, #888); stroke-width: 1.5; }
.card { position: absolute; min-width: 90px; max-width: 340px; border: 1px solid var(--vscode-editorWidget-border, var(--vscode-panel-border, #8886)); border-radius: 6px; background: var(--vscode-editorWidget-background, #8881); font: 12px/20px var(--vscode-editor-font-family, monospace); overflow: hidden; }
.head { padding: 2px 10px; opacity: .7; border-bottom: 1px solid var(--vscode-panel-border, #8884); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.row { display: flex; gap: 8px; padding: 0 10px; white-space: nowrap; box-sizing: border-box; width: 100%; }
button.row { color: inherit; background: transparent; border: 0; font: inherit; text-align: left; cursor: pointer; }
button.row:hover { background: var(--vscode-list-hoverBackground, #8882); }
.key { color: var(--vscode-symbolIcon-propertyForeground, inherit); flex: none; max-width: 150px; overflow: hidden; text-overflow: ellipsis; opacity: .85; }
.val { flex: 1; overflow: hidden; text-overflow: ellipsis; }
.string { color: var(--vscode-debugTokenExpression-string, #ce9178); }
.number { color: var(--vscode-debugTokenExpression-number, #b5cea8); }
.boolean { color: var(--vscode-debugTokenExpression-boolean, #4e94ce); }
.other, .size { opacity: .7; }
.error { color: var(--vscode-errorForeground, #f48771); }
.changed { box-shadow: inset 3px 0 0 var(--vscode-kunai-warn, #d7a65f); }
.hit { background: var(--vscode-editor-findMatchHighlightBackground, #ea5c0055); }
.now { background: var(--vscode-editor-findMatchBackground, #9e6a03aa); }
`
