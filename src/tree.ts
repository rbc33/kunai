import path from 'node:path'
import * as vscode from 'vscode'
import { children, inline, inlineLog, place, prettyLog } from './format'
import { graphValue } from './graph'
import { duration } from './runtime/probes'
import type { Value } from './protocol'
import type { Step } from './resolver'
import type { Log, Store } from './store'

export type TimeFormat = 'clock' | 'previous' | 'start'

export type Node = { log: Log; times: number; time?: string } | { name: string; value: Value; parent: string } | { step: Step; id: string }

const ICONS = { log: 'circle-small-filled', warn: 'warning', error: 'error', network: 'globe' }

/** The panel: every log, newest first, with its values as a tree. */
export class LogTree implements vscode.TreeDataProvider<Node>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>()
  readonly onDidChangeTreeData = this.emitter.event
  readonly view: vscode.TreeView<Node>
  private filterText = ''
  timeFormat: TimeFormat = 'clock'
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly store: Store) {
    this.view = vscode.window.createTreeView('kunai.logs', { treeDataProvider: this, canSelectMany: true })
    store.onChange(() => {
      this.timer ??= setTimeout(() => {
        this.timer = undefined
        this.refresh()
      }, 120)
    })
  }

  get filter(): string {
    return this.filterText
  }

  set filter(text: string) {
    this.filterText = text.trim().toLowerCase()
    this.refresh()
  }

  refresh(): void {
    const { paused } = this.store
    this.view.message = [paused ? 'Capture is paused.' : '', this.filterText ? `Filter: ${this.filterText}` : ''].filter(Boolean).join('  ') || undefined
    this.emitter.fire()
  }

  getChildren(node?: Node): Node[] {
    if (!node) return this.roots()
    if ('step' in node) return []
    if ('log' in node && node.log.trail) return node.log.trail.map((step, i) => ({ step, id: `${node.log.id}/step${i}` }))
    const parent = 'log' in node ? String(node.log.id) : `${node.parent}/${node.name}`
    if ('value' in node) return children(node.value).map(([name, value]) => ({ name, value, parent }))
    const { args } = node.log
    if (args.length === 1) return children(args[0]).map(([name, value]) => ({ name, value, parent }))
    return args.map((value, i) => ({ name: String(i), value, parent }))
  }

  private roots(): Node[] {
    const nodes: { log: Log; times: number; key: string; time?: string }[] = []
    let first: number | undefined
    let previous: number | undefined
    for (const log of this.store.logs) {
      const text = inlineLog(log, 300)
      if (this.filterText && !`${log.level} ${text} ${log.at?.file ?? ''}`.toLowerCase().includes(this.filterText)) continue
      const key = `${log.level}|${log.at?.file}:${log.at?.line}|${text}`
      const last = nodes[nodes.length - 1]
      const since = this.timeFormat === 'start' ? first : previous
      const time = this.timeFormat === 'clock' ? undefined : since === undefined ? 'start' : `+${duration(Math.max(0, log.time - since)).replace(/\.00 ms/, ' ms')}`
      first ??= log.time
      previous = log.time
      if (last?.key === key) nodes[nodes.length - 1] = { log, times: last.times + 1, key, time }
      else nodes.push({ log, times: 1, key, time })
    }
    return nodes.reverse()
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if ('step' in node) {
      const { name, at } = node.step
      const item = new vscode.TreeItem(name)
      item.id = node.id
      item.description = place(node.step)
      const uri = vscode.Uri.file(at.file)
      const position = new vscode.Position(at.line, 0)
      item.command = { command: 'vscode.open', title: 'Go to Source', arguments: [uri, { selection: new vscode.Range(position, position), preserveFocus: true }] }
      return item
    }
    if ('value' in node) {
      const item = new vscode.TreeItem(`${node.name}: ${inline(node.value, 200, true)}`, children(node.value).length ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None)
      item.id = `${node.parent}/${node.name}`
      item.contextValue = children(node.value).length ? 'value-graph' : 'value'
      return item
    }
    const { log, times } = node
    const expandable = !!log.trail?.length || (this.getChildren(node).some((c) => 'value' in c) && (log.args.length > 1 ? log.args.some((a) => children(a).length) : true))
    const item = new vscode.TreeItem(inlineLog(log, 300) || "''", expandable ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None)
    item.id = String(log.id)
    item.contextValue = graphValue(log.args) ? 'log-graph' : 'log'
    item.iconPath = new vscode.ThemeIcon(log.method === 'logpoint' ? 'debug-breakpoint-log' : ICONS[log.level], new vscode.ThemeColor(`kunai.${log.level}`))
    const where = log.at ? `${path.basename(log.at.file)}:${log.at.line + 1}` : log.session.name
    item.description = [times > 1 ? `×${times}` : '', where, node.time ?? new Date(log.time).toLocaleTimeString()].filter(Boolean).join(' · ')
    // Not a plain string: RSCode draws only its first line inside the box.
    item.tooltip = new vscode.MarkdownString().appendCodeblock(prettyLog(log).slice(0, 3000), 'javascript')
    if (log.at) item.command = { command: 'kunai.openLocation', title: 'Go to Source', arguments: [log.id] }
    return item
  }

  dispose(): void {
    clearTimeout(this.timer)
    this.view.dispose()
    this.emitter.dispose()
  }
}
