import * as vscode from 'vscode'
import { inlineLog, isAside, prettyArgs, prettyLog } from './format'
import { graphValue } from './graph'
import type { Level } from './protocol'
import type { Log, NearValue, Store } from './store'

const LEVELS: Level[] = ['log', 'network', 'warn', 'error']

/** Values at the end of the lines that logged them. */
export class InlineValues implements vscode.Disposable {
  private readonly types = new Map<Level, vscode.TextEditorDecorationType>()
  private readonly flag = vscode.window.createTextEditorDecorationType({
    rangeBehavior: vscode.DecorationRangeBehavior.ClosedOpen,
    after: { contentText: '⚑', color: new vscode.ThemeColor('kunai.near'), margin: '0 0 0 2.5ch' },
  })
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
    this.disposables.push(...this.types.values(), this.flag, vscode.window.onDidChangeVisibleTextEditors(() => this.schedule()), { dispose: store.onChange(() => this.schedule()) })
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
      // A request is also shown where it was asked for, unless that line has something of its own.
      const asked = new Map<string, Log[]>()
      for (const log of this.store.logs) {
        for (const { file, line } of log.callers ?? []) {
          if (byFile.get(file)?.has(line)) continue
          const key = `${line}:${file}`
          asked.set(key, [...(asked.get(key) ?? []), log])
        }
      }
      for (const [key, logs] of asked) {
        const file = key.slice(key.indexOf(':') + 1)
        if (!byFile.has(file)) byFile.set(file, new Map())
        byFile.get(file)!.set(parseInt(key), logs)
      }
    }
    for (const editor of vscode.window.visibleTextEditors) {
      if (editor.document.uri.scheme !== 'file') continue
      const near = this.enabled ? this.store.nearValues(editor.document.uri.fsPath) : new Map<number, NearValue[]>()
      const options = new Map<Level, vscode.DecorationOptions[]>(LEVELS.map((l) => [l, []]))
      for (const [line, logs] of byFile.get(editor.document.uri.fsPath) ?? []) {
        if (line >= editor.document.lineCount) continue
        // `fetch(url).then(console.log)` gives both on one line: what the user logged goes first.
        // A timepoint or a hook shares its line with whatever that line logs, and is shown after it.
        const asides = ['⏱', '↻'].map((mark) => logs.filter((l) => isAside(l) && inlineLog(l, 80).startsWith(mark)).pop())
        const plain = logs.filter((l) => l.level !== 'network' && !isAside(l))
        const own = plain.length ? plain : logs.filter((l) => l.level !== 'network')
        // What is asked for all the time would hide the other requests of a shared function.
        const requests = logs.filter((l) => !this.store.polling(l))
        const shown = own.length ? own : requests.length ? requests : logs
        const last = shown[shown.length - 1]
        const end = editor.document.lineAt(line).range.end
        const count = this.store.polling(last) ? 1 : shown.length
        const times = count > 1 ? `  ×${count}` : ''
        const mark = last.method === 'uncaught' || last.method === 'thrown' ? '✖ ' : last.method === 'logpoint' && !isAside(last) ? '◆ ' : ''
        const value = inlineLog(last, this.maxLength) || "''"
        options.get(last.level)?.push({
          range: new vscode.Range(end, end),
          hoverMessage: near.has(line) ? [this.hover(logs), this.nearHover(line, near.get(line)!)] : this.hover(logs),
          renderOptions: { after: { contentText: mark + value + times + asides.map((l) => (l && l !== last ? `  ${inlineLog(l, 80)}` : '')).join('') + (near.has(line) ? '  ⚑' : '') } },
        })
        near.delete(line)
      }
      editor.setDecorations(this.flag, [...near].filter(([line]) => line < editor.document.lineCount).map(([line, values]) => {
        const { end } = editor.document.lineAt(line).range
        return { range: new vscode.Range(end, end), hoverMessage: this.nearHover(line, values) }
      }))
      for (const [level, type] of this.types) editor.setDecorations(type, options.get(level)!)
    }
  }

  /** The values of a line that nobody logged. */
  private nearHover(line: number, all: NearValue[]): vscode.MarkdownString {
    const md = new vscode.MarkdownString('', true)
    md.isTrusted = { enabledCommands: ['kunai.toggleLogpoint'] }
    md.appendMarkdown(`⚑ Not logged, but seen · [Log this line](command:kunai.toggleLogpoint?${encodeURIComponent(JSON.stringify([line]))} "Add a logpoint here")\n\n`)
    for (const { values, count, kind } of all) {
      const where = all.some((v) => v.kind !== kind) ? `${kind === 'node' ? 'server' : 'page'} · ` : ''
      for (const [i, [run, args]] of values.slice(all.length > 2 ? -1 : -3).reverse().entries()) {
        const body = prettyArgs(args)
        if (count > 1 || where) md.appendMarkdown(`${where}run ${run}${i === 0 ? ` of ${count}` : ''}\n`)
        md.appendCodeblock(body.length > 2000 ? body.slice(0, 2000) + '\n…' : body, 'javascript')
      }
    }
    return md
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
      md.appendCodeblock(body.length > 4000 ? body.slice(0, 4000) + '\n…' : body, log.level === 'error' ? 'text' : log.session.language ?? 'javascript')
    }
    if (logs.length > shown.length) md.appendText(`${logs.length - shown.length} older values in the Kunai panel`)
    return md
  }

  dispose(): void {
    clearTimeout(this.timer)
    for (const d of this.disposables) d.dispose()
  }
}
