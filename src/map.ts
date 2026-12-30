import path from 'node:path'
import * as vscode from 'vscode'
import { inlineLog, prettyLog, trend } from './format'
import type { Log, Store } from './store'
import { mover } from './store'
import { SLOW, type LogTree, type Node } from './tree'

interface Place {
  file: string
  line: number
  /** One of the requests of a line that makes several. */
  request?: string
}
export type MapNode = { group: 'watch' } | { file: string } | { place: Place; watched: boolean } | { inner: Node }

const MAX_HISTORY = 50
const id = (n: { place: Place; watched: boolean }) => `${n.watched ? 'watch' : 'place'}:${n.place.file}:${n.place.line}:${n.place.request ?? ''}`
const same = (a: Place, b: Place) => a.file === b.file && a.line === b.line

/** The Map: every line that logged, by file, with its last value and how it got there. Watched lines come first. */
export class LogMap implements vscode.TreeDataProvider<MapNode>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<MapNode[] | undefined>()
  /** The rows that are shown, always the same object for a line. */
  private readonly rows = new Map<string, MapNode & { place: Place }>()
  private slow: ReturnType<typeof setTimeout> | undefined
  readonly onDidChangeTreeData = this.emitter.event
  private readonly view: vscode.TreeView<MapNode>
  private readonly unsubscribe: () => void
  private timer: ReturnType<typeof setTimeout> | undefined
  private watches: Place[]

  constructor(private readonly store: Store, private readonly logs: LogTree, private readonly memory: vscode.Memento) {
    this.watches = memory.get<Place[]>('watches', [])
    this.view = vscode.window.createTreeView('kunai.map', { treeDataProvider: this })
    this.unsubscribe = store.onChange((quiet) => (quiet ? this.scheduleSlow() : this.schedule()))
  }

  /** Only the lines with requests that repeat, and not each time. */
  private scheduleSlow(): void {
    this.slow ??= setTimeout(() => {
      this.slow = undefined
      const rows = this.timer ? [] : [...this.rows.values()].filter((r) => this.at(r.place).some((l) => this.store.polling(l)))
      if (rows.length) this.emitter.fire(rows)
    }, SLOW)
  }

  private row(place: Place, watched: boolean): MapNode {
    const key = id({ place, watched })
    let row = this.rows.get(key)
    if (!row) this.rows.set(key, (row = { place, watched }))
    return row
  }

  private schedule(): void {
    this.timer ??= setTimeout(() => {
      this.timer = undefined
      this.emitter.fire(undefined)
    }, 150)
  }

  /** Pins a line, or lets it go. */
  toggleWatch(place: Place): boolean {
    const at = this.watches.findIndex((w) => same(w, place))
    if (at >= 0) this.watches.splice(at, 1)
    else this.watches.push({ file: place.file, line: place.line })
    this.save()
    return at < 0
  }

  private save(): void {
    void this.memory.update('watches', this.watches)
    this.schedule()
  }

  edit(file: string, start: number, startsAtLineStart: boolean, removed: number, added: number): void {
    if (removed === added || !this.watches.some((w) => w.file === file)) return
    const move = mover(start, startsAtLineStart, removed, added)
    this.watches = this.watches.flatMap((w) => {
      const line = w.file === file ? move(w.line) : w.line
      return line === undefined ? [] : [{ file: w.file, line }]
    })
    this.save()
  }

  private at(place: Place): Log[] {
    return this.store.logs.filter((l) => l.at && same(l.at, place) && (!place.request || l.request === place.request))
  }

  getChildren(node?: MapNode): MapNode[] {
    if (!node) {
      this.rows.clear()
      const files = [...new Set(this.store.logs.flatMap((l) => (l.at ? [l.at.file] : [])))].sort()
      return [...(this.watches.length ? [{ group: 'watch' as const }] : []), ...files.map((file) => ({ file }))]
    }
    if ('group' in node) return this.watches.map((place) => this.row(place, true))
    if ('file' in node) {
      const lines = new Set(this.store.logs.flatMap((l) => (l.at?.file === node.file ? [l.at.line] : [])))
      return [...lines].sort((a, b) => a - b).flatMap((line) => {
        const place = { file: node.file, line }
        const all = this.at(place)
        const requests = [...new Set(all.flatMap((l) => l.request ?? []))]
        // A shared function that makes every request: each one has its row.
        if (requests.length < 2) return [this.row(place, false)]
        return [...(all.some((l) => !l.request) ? [this.row(place, false)] : []), ...requests.map((request) => this.row({ ...place, request }, false))]
      })
    }
    if ('place' in node) return this.at(node.place).slice(-MAX_HISTORY).reverse().map((log) => ({ inner: { log, times: 1 } }))
    return this.logs.getChildren(node.inner).map((inner) => ({ inner }))
  }

  getTreeItem(node: MapNode): vscode.TreeItem {
    const { Collapsed, Expanded, None } = vscode.TreeItemCollapsibleState
    if ('group' in node) {
      const item = new vscode.TreeItem('Watching', Expanded)
      item.id = 'watch'
      item.iconPath = new vscode.ThemeIcon('eye')
      return item
    }
    if ('file' in node) {
      const item = new vscode.TreeItem(path.basename(node.file), Expanded)
      item.id = `file:${node.file}`
      const folder = path.dirname(vscode.workspace.asRelativePath(node.file, false))
      item.description = folder === '.' ? '' : folder
      item.iconPath = vscode.ThemeIcon.File
      item.resourceUri = vscode.Uri.file(node.file)
      return item
    }
    if ('place' in node) {
      const { file, line } = node.place
      const all = this.at(node.place)
      const last = all[all.length - 1]
      const times = all.reduce((n, l) => n + (l.times ?? 1), 0)
      const item = new vscode.TreeItem(`${line + 1}  ${last ? inlineLog(last, 200) || "''" : 'no value yet'}`, all.length > 1 || last ? Collapsed : None)
      item.id = id(node)
      item.contextValue = this.watches.some((w) => same(w, node.place)) ? 'place-watched' : 'place'
      const change = trend(all)
      item.description = [node.watched ? path.basename(file) : '', change, times > 1 ? `×${times}` : ''].filter(Boolean).join(' · ')
      item.iconPath = new vscode.ThemeIcon(node.watched ? 'pinned' : last?.level === 'error' ? 'error' : last?.level === 'warn' ? 'warning' : last?.level === 'network' ? 'globe' : 'circle-small-filled', new vscode.ThemeColor(`kunai.${last?.level ?? 'log'}`))
      if (last) item.tooltip = new vscode.MarkdownString().appendCodeblock(prettyLog(last).slice(0, 3000), last.session.language ?? 'javascript')
      const position = new vscode.Position(line, 0)
      item.command = { command: 'vscode.open', title: 'Go to Source', arguments: [vscode.Uri.file(file), { selection: new vscode.Range(position, position), preserveFocus: true }] }
      return item
    }
    const item = this.logs.getTreeItem(node.inner)
    // The same log can be here twice, below its file and as a watch.
    item.id = undefined
    if ('log' in node.inner) item.description = new Date(node.inner.log.time).toLocaleTimeString()
    return item
  }

  dispose(): void {
    clearTimeout(this.timer)
    clearTimeout(this.slow)
    this.unsubscribe()
    this.view.dispose()
    this.emitter.dispose()
  }
}
