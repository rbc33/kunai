import path from 'node:path'
import * as vscode from 'vscode'
import type { Control, Point } from './protocol'
import type { Store } from './store'

const SCRIPT = /\.([cm]?[jt]sx?|vue|svelte|pyw?)$/i
const PYTHON = /\.pyw?$/i

/** Turns the editor's breakpoints into logpoints, and draws the coverage. */
export class Points implements vscode.Disposable {
  coverage = false
  predict = false
  enabled = true
  control: Control = { version: 0, instrument: false, points: {} }
  private readonly disposables: vscode.Disposable[] = []
  private readonly marks: Record<'full' | 'part' | 'none', vscode.TextEditorDecorationType>
  private timer: ReturnType<typeof setTimeout> | undefined
  private told = false

  constructor(private readonly store: Store, media: vscode.Uri, private readonly onControl: (control: Control) => void) {
    const mark = (name: string) => vscode.window.createTextEditorDecorationType({ gutterIconPath: vscode.Uri.joinPath(media, `coverage-${name}.svg`), gutterIconSize: 'contain' })
    this.marks = { full: mark('full'), part: mark('part'), none: mark('none') }
    this.disposables.push(
      ...Object.values(this.marks),
      vscode.debug.onDidChangeBreakpoints(() => this.update()),
      vscode.window.onDidChangeVisibleTextEditors(() => this.schedule()),
      { dispose: store.onChange(() => this.schedule()) },
    )
  }

  /** Reads the breakpoints again and tells the programs. */
  update(): void {
    const points: Record<string, Point[]> = {}
    let count = 0
    if (this.enabled) {
      for (const b of vscode.debug.breakpoints) {
        if (!(b instanceof vscode.SourceBreakpoint) || !b.enabled) continue
        const { uri, range } = b.location
        if (uri.scheme !== 'file' || !SCRIPT.test(uri.fsPath)) continue
        // JavaScript gets probes when it loads. Python does not need them.
        if (!PYTHON.test(uri.fsPath)) count++
        ;(points[uri.fsPath] ??= []).push({ line: range.start.line + 1, message: b.logMessage || undefined, condition: b.condition || undefined })
      }
    }
    const instrument = this.enabled && (this.coverage || this.predict || count > 0)
    const was = this.control
    const predict = this.enabled && this.predict
    const coverage = this.enabled && this.coverage
    const asks = instrument || Object.keys(points).length > 0
    const asked = was.instrument || Object.keys(was.points).length > 0
    if (!predict) this.store.forgetNear()
    if (instrument === was.instrument && predict === !!was.predict && coverage === !!was.coverage && JSON.stringify(points) === JSON.stringify(was.points)) return this.schedule()
    this.control = { version: Date.now(), instrument, predict, coverage, points }
    this.onControl(this.control)
    this.store.keepPoints((file, line) => !!points[file]?.some((p) => p.line === line + 1))
    if (((asks && !asked) || (coverage && !was.coverage)) && was.version && this.store.uninstrumented(coverage && !was.coverage) && !this.told) {
      this.told = true
      void vscode.window.showInformationMessage('Kunai: this starts with the next run. Restart your program, and reload the page.')
    }
    this.schedule()
  }

  /** The share of the statements of a file that ran. */
  percent(file: string): number | undefined {
    const lines = this.coverage ? this.store.coverageOf(file) : undefined
    if (!lines) return undefined
    let ran = 0, total = 0
    for (const [r, t] of lines.values()) {
      ran += r
      total += t
    }
    return total ? Math.floor((ran / total) * 100) : undefined
  }

  schedule(): void {
    this.timer ??= setTimeout(() => {
      this.timer = undefined
      this.render()
    }, 80)
  }

  private render(): void {
    for (const editor of vscode.window.visibleTextEditors) {
      const { document } = editor
      if (document.uri.scheme !== 'file') continue
      const lines = this.coverage ? this.store.coverageOf(document.uri.fsPath) : undefined
      const ranges: Record<'full' | 'part' | 'none', vscode.Range[]> = { full: [], part: [], none: [] }
      for (const [line, [ran, total]] of lines ?? []) {
        if (line >= 0 && line < document.lineCount) ranges[ran === 0 ? 'none' : ran < total ? 'part' : 'full'].push(new vscode.Range(line, 0, line, 0))
      }
      for (const key of ['full', 'part', 'none'] as const) editor.setDecorations(this.marks[key], ranges[key])
    }
  }

  dispose(): void {
    clearTimeout(this.timer)
    for (const d of this.disposables) d.dispose()
  }
}

/** Adds or removes a logpoint on the lines of the cursors, also where the editor knows no debugger. */
export function toggleLogpoint(message?: '$time' | '$trace', at?: number): void {
  const editor = vscode.window.activeTextEditor
  if (!editor || editor.document.uri.scheme !== 'file' || !SCRIPT.test(editor.document.uri.fsPath)) {
    void vscode.window.showInformationMessage(`Kunai: logpoints work in JavaScript, TypeScript and Python files${editor ? `, not in ${path.basename(editor.document.uri.fsPath)}` : ''}.`)
    return
  }
  const { uri } = editor.document
  for (const line of at === undefined ? new Set(editor.selections.map((s) => s.active.line)) : [at]) {
    const here = vscode.debug.breakpoints.filter((b) => b instanceof vscode.SourceBreakpoint && b.location.uri.fsPath === uri.fsPath && b.location.range.start.line === line)
    // The same kind again takes it away, another kind takes its place.
    const same = here.some((b) => !message || b.logMessage === message)
    if (here.length) vscode.debug.removeBreakpoints(here)
    if (!same) vscode.debug.addBreakpoints([new vscode.SourceBreakpoint(new vscode.Location(uri, new vscode.Position(line, 0)), true, undefined, undefined, message)])
  }
}
