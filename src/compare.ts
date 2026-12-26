import * as vscode from 'vscode'
import { expandedLog, inlineLog, place } from './format'
import type { Log, Store } from './store'

const SCHEME = 'kunai-value'
const time = (log: Log) => new Date(log.time).toLocaleTimeString()

/** Two logged values side by side, in the editor's own diff. */
export class Compare implements vscode.Disposable {
  private readonly texts = new Map<string, string>()
  private readonly provider: vscode.Disposable

  constructor(private readonly store: Store) {
    this.provider = vscode.workspace.registerTextDocumentContentProvider(SCHEME, { provideTextDocumentContent: (uri) => this.texts.get(uri.path) ?? 'This value is gone.' })
  }

  /** The earlier values of the same line, the closest first. */
  before(log: Log): Log[] {
    const { at } = log
    if (!at) return []
    return this.store.logs.filter((l) => l.id < log.id && l.at?.file === at.file && l.at.line === at.line && l.level === log.level).reverse()
  }

  private document(log: Log): vscode.Uri {
    // Text and not JavaScript, or the editor would report errors in it.
    const name = `/${log.id}.txt`
    this.texts.set(name, expandedLog(log))
    if (this.texts.size > 100) this.texts.delete(this.texts.keys().next().value!)
    return vscode.Uri.from({ scheme: SCHEME, path: name })
  }

  async show(one: Log, two: Log): Promise<void> {
    const [a, b] = one.id < two.id ? [one, two] : [two, one]
    const where = (log: Log) => (log.at ? place({ name: '', at: log.at }) : log.session.name)
    const title = where(a) === where(b) ? `${where(a)}  ${time(a)} ↔ ${time(b)}` : `${where(a)} ↔ ${where(b)}`
    await vscode.commands.executeCommand('vscode.diff', this.document(a), this.document(b), title, { preview: true })
  }

  /** Asks for the other value: first those of the same line, then the rest. */
  async pick(log: Log): Promise<void> {
    const line = this.before(log)
    const others = this.store.logs.filter((l) => l.id !== log.id && !line.includes(l)).reverse()
    const item = (l: Log) => ({ label: inlineLog(l, 90) || "''", description: `${l.at ? place({ name: '', at: l.at }) : l.session.name} · ${time(l)}`, log: l })
    const items: (vscode.QuickPickItem & { log?: Log })[] = [
      ...(line.length ? [{ label: 'Earlier on this line', kind: vscode.QuickPickItemKind.Separator }, ...line.slice(0, 50).map(item)] : []),
      ...(others.length ? [{ label: 'Other logs', kind: vscode.QuickPickItemKind.Separator }, ...others.slice(0, 200).map(item)] : []),
    ]
    if (!items.length) return void vscode.window.showInformationMessage('Kunai: there is nothing to compare it with yet.')
    const picked = await vscode.window.showQuickPick(items, { title: `Compare ${inlineLog(log, 50)} with…`, matchOnDescription: true })
    if (picked?.log) await this.show(log, picked.log)
  }

  dispose(): void {
    this.provider.dispose()
  }
}
