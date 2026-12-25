import crypto from 'node:crypto'
import path from 'node:path'
import * as vscode from 'vscode'
import { pretty, prettyLog } from './format'
import { GraphPanel, graphValue } from './graph'
import { InlineValues } from './inline'
import { Points, toggleLogpoint } from './points'
import { Queries } from './query'
import { Resolver } from './resolver'
import { installRuntime, Server } from './server'
import { Store } from './store'
import { LogTree, type Node } from './tree'

const config = <T>(name: string): T => vscode.workspace.getConfiguration('kunai').get<T>(name) as T
const workspaceFolders = () => (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath)

const quoteOption = (file: string) => (/\s/.test(file) ? `"${file}"` : file)

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const resolver = new Resolver(workspaceFolders())
  const store = new Store(resolver)
  const inline = new InlineValues(store)
  const tree = new LogTree(store)
  const graph = new GraphPanel(store, vscode.Uri.joinPath(context.extensionUri, 'dist'))
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90)
  status.name = 'Kunai'
  status.command = 'kunai.showMenu'
  const points = new Points(store, vscode.Uri.joinPath(context.extensionUri, 'media'), (control) => server?.configure(config('captureNetwork'), control))
  context.subscriptions.push(inline, tree, graph, points, status)

  // Forward slashes: a backslash is an escape in NODE_OPTIONS.
  const runtime = installRuntime(path.join(context.extensionPath, 'dist'))
  const hook = runtime.hook.replace(/\\/g, '/')
  const queries = new Queries(store, workspaceFolders)

  let token = context.workspaceState.get<string>('token')
  if (!token) {
    token = crypto.randomBytes(18).toString('base64url')
    await context.workspaceState.update('token', token)
  }

  let server: Server | undefined
  let failure = ''
  async function restart(): Promise<void> {
    server?.dispose()
    server = undefined
    failure = ''
    const folders = workspaceFolders()
    resolver.setRoots(folders)
    if (folders.length) {
      const next = new Server(folders, token!, config('captureNetwork'), (batch, via) => void store.add(batch, via), (tool, args) => queries.answer(tool, args))
      try {
        next.configure(config('captureNetwork'), points.control)
        await next.start()
        server = next
      } catch (e) {
        failure = String(e)
      }
    }
    showStatus()
  }
  context.subscriptions.push({ dispose: () => server?.dispose() })

  function showStatus(): void {
    const errors = store.logs.reduce((n, log) => n + (log.level === 'error' ? 1 : 0), 0)
    const file = vscode.window.activeTextEditor?.document.uri.fsPath
    const percent = file ? points.percent(file) : undefined
    status.text = failure || !server ? '$(circle-slash) Kunai' : store.paused ? '$(debug-pause) Kunai' : `$(terminal) Kunai ${store.logs.length}${errors ? `  $(error) ${errors}` : ''}${percent === undefined ? '' : `  $(shield) ${percent}%`}`
    status.tooltip = failure ? `Kunai could not start: ${failure}` : !server ? 'Kunai needs an open folder' : percent === undefined ? 'Kunai: inline logs' : `Kunai: ${percent}% of the statements of this file have run`
    status.show()
  }
  context.subscriptions.push({ dispose: store.onChange(showStatus) })

  function applyConfig(): void {
    inline.enabled = config('inline.enabled')
    inline.maxLength = config('inline.maxLength')
    store.preserve = config('preserveLogs')
    store.max = config('maxLogs')
    points.enabled = config('logpoints.enabled')
    points.coverage = config('coverage.enabled')
    points.update()
    const env = context.environmentVariableCollection
    env.clear()
    if (config('injectTerminals')) {
      env.description = 'Shows console.log values next to your code'
      env.append('NODE_OPTIONS', ` --require ${quoteOption(hook)}`)
      env.append('BUN_OPTIONS', ` --preload=${quoteOption(hook)}`)
    }
    inline.schedule()
  }

  // Code Runner starts programs in its output channel, where they do not get the terminal's environment.
  const codeRunner = () => {
    if (!vscode.extensions.getExtension('formulahendry.code-runner')) return undefined
    const settings = vscode.workspace.getConfiguration('code-runner')
    return settings.get<boolean>('runInTerminal') ? undefined : settings
  }
  let offered = false
  async function offerCodeRunner(): Promise<void> {
    const language = vscode.window.activeTextEditor?.document.languageId ?? ''
    if (offered || !/^(java|type)script/.test(language) || context.globalState.get('codeRunner.dismissed') || !codeRunner()) return
    offered = true
    const yes = 'Run in Terminal'
    const never = "Don't Ask Again"
    const answer = await vscode.window.showInformationMessage("Kunai cannot see programs that Code Runner starts in the Output panel. Let Code Runner use the terminal instead?", yes, never)
    if (answer === yes) await vscode.commands.executeCommand('kunai.useCodeRunnerTerminal')
    if (answer === never) await context.globalState.update('codeRunner.dismissed', true)
  }

  const copy = async (text: string, message: string) => {
    await vscode.env.clipboard.writeText(text)
    void vscode.window.showInformationMessage(message)
  }
  const command = (name: string, run: (...args: any[]) => unknown) => context.subscriptions.push(vscode.commands.registerCommand(`kunai.${name}`, run))
  const find = (id: unknown) => store.logs.find((log) => log.id === id)

  command('clear', () => store.clear())
  command('toggleInline', async () => {
    await vscode.workspace.getConfiguration('kunai').update('inline.enabled', !inline.enabled, vscode.ConfigurationTarget.Global)
  })
  command('togglePause', () => {
    store.paused = !store.paused
    tree.refresh()
    showStatus()
  })
  command('filter', async () => {
    const text = await vscode.window.showInputBox({ title: 'Filter logs', value: tree.filter, placeHolder: 'Text, file name or level (error, warn, network). Empty shows everything.' })
    if (text !== undefined) tree.filter = text
  })
  command('copyValue', async (target: number | Node) => {
    const log = typeof target === 'number' ? find(target) : target && 'log' in target ? target.log : undefined
    const text = log ? prettyLog(log) : target && typeof target === 'object' && 'value' in target ? pretty(target.value) : undefined
    if (text === undefined) return
    await vscode.env.clipboard.writeText(text)
    vscode.window.setStatusBarMessage('Kunai: value copied', 2000)
  })
  command('showGraph', (target?: number | Node) => {
    if (target && typeof target === 'object' && 'value' in target) return graph.showValue(target.name, target.value)
    let log = typeof target === 'number' ? find(target) : target && 'log' in target ? target.log : undefined
    if (target === undefined) {
      // From the palette: the last value of the current line.
      const editor = vscode.window.activeTextEditor
      const here = store.logs.filter((l) => l.at && l.at.file === editor?.document.uri.fsPath && l.at.line === editor.selection.active.line)
      log = here.filter((l) => graphValue(l.args)).pop() ?? here.pop()
      if (!log) return void vscode.window.showInformationMessage('Kunai: put the cursor on a line with a logged value.')
    }
    if (log) graph.showLog(log)
  })
  command('openLocation', async (id: number) => {
    const at = find(id)?.at
    if (!at) return
    const position = new vscode.Position(at.line, 0)
    await vscode.window.showTextDocument(vscode.Uri.file(at.file), { selection: new vscode.Range(position, position), preserveFocus: true, preview: true })
  })
  command('copyShellSetup', () => {
    const line = process.platform === 'win32' ? `$env:NODE_OPTIONS="$env:NODE_OPTIONS --require ${hook}"` : `export NODE_OPTIONS="$NODE_OPTIONS --require ${quoteOption(hook).replace(/"/g, '\\"')}"`
    return copy(line, 'Copied. Paste it in your terminal, or in ~/.zshrc to have it everywhere. It only acts in folders you have opened with Kunai.')
  })
  command('connectAgent', async () => {
    const server = { command: 'node', args: [runtime.mcp] }
    const json = (value: object) => JSON.stringify(value, null, 2)
    const picked = await vscode.window.showQuickPick([
      { label: 'Claude Code', detail: 'A command for the terminal. Works in every project.', text: `claude mcp add --scope user kunai -- node ${quoteOption(runtime.mcp)}`, note: 'Copied. Run it once in a terminal, then start a new Claude Code session.' },
      { label: 'VS Code (Copilot)', detail: 'The contents of .vscode/mcp.json', text: json({ servers: { kunai: { type: 'stdio', ...server } } }), note: 'Copied. Paste it in .vscode/mcp.json.' },
      { label: 'Cursor, Cline and others', detail: 'An "mcpServers" entry for the agent\'s MCP settings', text: json({ mcpServers: { kunai: server } }), note: "Copied. Paste it in the agent's MCP settings." },
    ], { title: 'Let an AI agent read the logs and errors of your app' })
    if (picked) await copy(picked.text, picked.note)
  })
  command('toggleLogpoint', toggleLogpoint)
  command('toggleCoverage', async () => {
    const on = !points.coverage
    await vscode.workspace.getConfiguration('kunai').update('coverage.enabled', on, vscode.ConfigurationTarget.Global)
    vscode.window.setStatusBarMessage(`Kunai: coverage ${on ? 'on' : 'off'}`, 3000)
  })
  command('copyScriptTag', () => {
    if (!server) return vscode.window.showWarningMessage('Kunai needs an open folder.')
    return copy(`<script src="http://127.0.0.1:${server.port}/client.js?t=${server.token}${config('captureNetwork') ? '' : '&net=0'}"></script>`, 'Copied. Put it first in <head>, on your machine only: do not commit it.')
  })
  command('useCodeRunnerTerminal', () => codeRunner()?.update('runInTerminal', true, vscode.ConfigurationTarget.Global))
  command('showMenu', async () => {
    const items: (vscode.QuickPickItem & { run?: string })[] = [
      { label: '$(list-unordered) Show logs', run: 'kunai.logs.focus' },
      { label: '$(clear-all) Clear logs', run: 'kunai.clear' },
      { label: '$(filter) Filter logs', run: 'kunai.filter' },
      { label: store.paused ? '$(debug-start) Resume capture' : '$(debug-pause) Pause capture', run: 'kunai.togglePause' },
      { label: inline.enabled ? '$(eye-closed) Hide inline values' : '$(eye) Show inline values', run: 'kunai.toggleInline' },
      { label: '$(debug-breakpoint-log) Toggle logpoint on this line', run: 'kunai.toggleLogpoint' },
      { label: points.coverage ? '$(shield) Hide coverage' : '$(shield) Show coverage', run: 'kunai.toggleCoverage' },
      { label: '$(terminal) Copy setup line for external terminals', run: 'kunai.copyShellSetup' },
      { label: '$(hubot) Connect an AI agent (MCP)', run: 'kunai.connectAgent' },
      { label: '$(code) Copy <script> tag', run: 'kunai.copyScriptTag' },
    ]
    if (codeRunner()) items.push({ label: '$(play) Make Code Runner use the terminal', run: 'kunai.useCodeRunnerTerminal' })
    const picked = await vscode.window.showQuickPick(items, { title: failure ? `Kunai could not start: ${failure}` : 'Kunai' })
    if (picked?.run) await vscode.commands.executeCommand(picked.run)
  })

  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(() => {
      showStatus()
      void offerCodeRunner()
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => void restart()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('kunai')) return
      applyConfig()
      server?.configure(config('captureNetwork'), points.control)
      showStatus()
    }),
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.document.uri.scheme !== 'file') return
      // From the bottom up, so that earlier positions stay valid.
      for (const change of [...e.contentChanges].sort((a, b) => b.rangeOffset - a.rangeOffset)) {
        store.edit(e.document.uri.fsPath, change.range.start.line, change.range.start.character === 0, change.range.end.line - change.range.start.line, change.text.split('\n').length - 1)
      }
      inline.schedule()
      points.schedule()
    }),
  )

  applyConfig()
  await restart()
  void offerCodeRunner()
}

export function deactivate(): void {}
