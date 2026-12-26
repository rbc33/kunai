import * as vscode from 'vscode'
import { inlineLog, prettyLog } from './format'
import { graphValue } from './graph'
import type { Level } from './protocol'
import type { Log, Store } from './store'

const isTime = (log: Log): boolean => log.args[0]?.t === 'text' && log.args[0].v.startsWith('⏱')

const LEVELS: Level[] = ['log', 'network', 'warn', 'error']

/** Values at the end of the lines that logged them. */
export class InlineValues implements vscode.Disposable {
  private readonly types = new Map<Level, vscode.TextEditorDecorationType>()
  private readonly disposables: vscode.Disposable[] = []
  private timer: ReturnType<typeof setTimeout> | undefined
  enabled = true
  maxLength = 160

  constructor(private readonly store: Store) {
    for (const level of LEVELS) {
      this.types.set(level, vscode.window.createTextEditorDecorationType({
        rangeBehavior: vscode.DecorationRangeBehavior.ClosedOpen,
        after: { color: new vscode.ThemeColor(`kunai.${level}`), margin: '0 0 0 2.5ch' },
        overviewRulerColor: new vscode.ThemeColor(`kunai.${level}`),
        overviewRulerLane: vscode.OverviewRulerLane.Right,
      }))
    }
    this.disposables.push(...this.types.values(), vscode.window.onDidChangeVisibleTextEditors(() => this.schedule()), { dispose: store.onChange(() => this.schedule()) })
  }

  schedule(): void {
    this.timer ??= setTimeout(() => {
      this.timer = undefined
      this.render()
    }, 50)
  }

  private render(): void {
    const byFile = new Map<string, Map<number, Log[]>>()
    if (this.enabled) {
      for (const log of this.store.logs) {
        if (!log.at) continue
        let lines = byFile.get(log.at.file)
        if (!lines) byFile.set(log.at.file, (lines = new Map()))
        const logs = lines.get(log.at.line)
        if (logs) logs.push(log)
        else lines.set(log.at.line, [log])
      }
    }
    for (const editor of vscode.window.visibleTextEditors) {
      if (editor.document.uri.scheme !== 'file') continue
      const options = new Map<Level, vscode.DecorationOptions[]>(LEVELS.map((l) => [l, []]))
      for (const [line, logs] of byFile.get(editor.document.uri.fsPath) ?? []) {
        if (line >= editor.document.lineCount) continue
        // `fetch(url).then(console.log)` gives both on one line: what the user logged goes first.
        // A timepoint shares its line with whatever that line logs, and is shown after it.
        const clock = logs.filter((l) => l.method === 'logpoint' && isTime(l)).pop()
        const plain = logs.filter((l) => l.level !== 'network' && !isTime(l))
        const own = plain.length ? plain : logs.filter((l) => l.level !== 'network')
        const last = (own.length ? own : logs)[(own.length || logs.length) - 1]
        const end = editor.document.lineAt(line).range.end
        const count = own.length || logs.length
        const times = count > 1 ? `  ×${count}` : ''
        const mark = last.method === 'uncaught' || last.method === 'thrown' ? '✖ ' : last.method === 'logpoint' ? '◆ ' : ''
        const value = inlineLog(last, this.maxLength) || "''"
        options.get(last.level)?.push({
          range: new vscode.Range(end, end),
          hoverMessage: this.hover(logs),
          renderOptions: { after: { contentText: mark + value + times + (clock && clock !== last ? `  ${inlineLog(clock, 80)}` : '') } },
        })
      }
      for (const [level, type] of this.types) editor.setDecorations(type, options.get(level)!)
    }
  }

  private hover(logs: Log[]): vscode.MarkdownString {
    const md = new vscode.MarkdownString('', true)
    // Only these commands may run from the hover, and they only take a log's number: the values are not trusted.
    md.isTrusted = { enabledCommands: ['kunai.copyValue', 'kunai.showGraph', 'kunai.compare', 'kunai.watch'] }
    const shown = logs.slice(-5).reverse()
    for (const [i, log] of shown.entries()) {
      const body = prettyLog(log)
      const id = encodeURIComponent(JSON.stringify([log.id]))
      const graph = graphValue(log.args) ? ` · [Graph](command:kunai.showGraph?${id} "Draw as a graph")` : ''
      const compare = shown[i + 1] ? ` · [Compare](command:kunai.compare?${id} "Compare with the value before")` : ''
      const watch = i === 0 ? ` · [Watch](command:kunai.watch?${id} "Keep this line in the Map, or remove it")` : ''
      md.appendMarkdown(`${new Date(log.time).toLocaleTimeString()} · [Copy](command:kunai.copyValue?${id} "Copy value")${graph}${compare}${watch}\n`)
      md.appendCodeblock(body.length > 4000 ? body.slice(0, 4000) + '\n…' : body, log.level === 'error' ? 'text' : 'javascript')
    }
    if (logs.length > shown.length) md.appendText(`${logs.length - shown.length} older values in the Kunai panel`)
    return md
  }

  dispose(): void {
    clearTimeout(this.timer)
    for (const d of this.disposables) d.dispose()
  }
}
