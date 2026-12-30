import crypto from 'node:crypto'
import path from 'node:path'
import * as vscode from 'vscode'
import { pretty, prettyLog } from './format'
import { GraphPanel, graphValue } from './graph'
import { Compare } from './compare'
import { InlineValues } from './inline'
import { LogMap, type MapNode } from './map'
import { Points, toggleLogpoint } from './points'
import { Queries } from './query'
import { Resolver } from './resolver'
import { installRuntime, Server } from './server'
import { Store, type Log } from './store'
import { LogTree, type Node, type TimeFormat } from './tree'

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
  const map = new LogMap(store, tree, context.workspaceState)
  const compare = new Compare(store)
  context.subscriptions.push(inline, tree, map, compare, graph, points, status)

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
    store.ignore = config<string[]>('ignoreRequests')
    store.dropIgnored()
    tree.timeFormat = config<TimeFormat>('timeFormat')
    tree.refresh()
    points.enabled = config('logpoints.enabled')
    points.coverage = config('coverage.enabled')
    points.predict = config('predictive.enabled')
    points.update()
    const env = context.environmentVariableCollection
    env.clear()
    if (config('injectTerminals')) {
      env.description = 'Shows console.log and print values next to your code'
      env.append('NODE_OPTIONS', ` --require ${quoteOption(hook)}`)
      // Always with the separator: what is there before is not known. The hook repairs the case of nothing.
      env.append('PYTHONPATH', path.delimiter + runtime.python)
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
    if (offered || !/^((java|type)script|python)/.test(language) || context.globalState.get('codeRunner.dismissed') || !codeRunner()) return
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
  type Target = number | Node | MapNode | undefined
  /** What a command was called on: the number of a log, or a row of one of the trees. */
  const node = (target: Target): Node | undefined => (target && typeof target === 'object' ? ('inner' in target ? target.inner : 'log' in target || 'value' in target ? target : undefined) : undefined)
  const logOf = (target: Target): Log | undefined => {
    if (typeof target === 'number') return find(target)
    if (target && typeof target === 'object' && 'place' in target) return lastAt(target.place)
    const inner = node(target)
    return inner && 'log' in inner ? inner.log : undefined
  }
  const lastAt = ({ file, line }: { file: string; line: number }) => store.logs.filter((l) => l.at?.file === file && l.at.line === line).pop()
  const cursor = () => {
    const editor = vscode.window.activeTextEditor
    return editor?.document.uri.scheme === 'file' ? { file: editor.document.uri.fsPath, line: editor.selection.active.line } : undefined
  }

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
  command('copyValue', async (target: Target) => {
    const log = logOf(target)
    const inner = node(target)
    const text = log ? prettyLog(log) : inner && 'value' in inner ? pretty(inner.value) : undefined
    if (text === undefined) return
    await vscode.env.clipboard.writeText(text)
    vscode.window.setStatusBarMessage('Kunai: value copied', 2000)
  })
  command('showGraph', (target?: Target) => {
    const inner = node(target)
    if (inner && 'value' in inner) return graph.showValue(inner.name, inner.value)
    let log = logOf(target)
    if (target === undefined) {
      // From the palette: the last value of the current line.
      const editor = vscode.window.activeTextEditor
      const here = store.logs.filter((l) => l.at && l.at.file === editor?.document.uri.fsPath && l.at.line === editor.selection.active.line)
      log = here.filter((l) => graphValue(l.args)).pop() ?? here.pop()
      if (!log) return void vscode.window.showInformationMessage('Kunai: put the cursor on a line with a logged value.')
    }
    if (log) graph.showLog(log)
  })
  command('compare', async (target?: Target, selected?: Target[]) => {
    const both = (selected ?? []).map(logOf).filter((l): l is Log => !!l)
    if (both.length === 2) return compare.show(both[0], both[1])
    const here = cursor()
    const log = target === undefined ? here && lastAt(here) : logOf(target)
    if (!log) return void vscode.window.showInformationMessage('Kunai: put the cursor on a line with a logged value.')
    // From the hover, straight to the value before.
    const before = typeof target === 'number' ? compare.before(log)[0] : undefined
    return before ? compare.show(before, log) : compare.pick(log)
  })
  command('ignoreRequest', async (target: Target) => {
    const url = logOf(target)?.request?.replace(/^\S+ /, '')
    if (!url || store.ignore.includes(url)) return
    await vscode.workspace.getConfiguration('kunai').update('ignoreRequests', [...store.ignore, url], vscode.ConfigurationTarget.Workspace)
    vscode.window.setStatusBarMessage(`Kunai: ${url} is left out. Setting: kunai.ignoreRequests`, 5000)
  })
  command('watch', (target?: Target) => {
    const place = target === undefined ? cursor() : typeof target === 'object' && 'place' in target ? target.place : logOf(target)?.at
    if (!place) return
    const on = map.toggleWatch(place)
    vscode.window.setStatusBarMessage(`Kunai: ${on ? 'watching' : 'no longer watching'} line ${place.line + 1}`, 3000)
  })
  command('unwatch', (target?: Target) => vscode.commands.executeCommand('kunai.watch', target))
  command('timeFormat', async () => {
    const items: (vscode.QuickPickItem & { value: TimeFormat })[] = [
      { label: 'Clock', description: '21:04:05', value: 'clock' },
      { label: 'Since the previous log', description: '+12 ms', value: 'previous' },
      { label: 'Since the first log', description: '+3.40 s', value: 'start' },
    ]
    const picked = await vscode.window.showQuickPick(items, { title: 'Show the time of each log as' })
    if (picked) await vscode.workspace.getConfiguration('kunai').update('timeFormat', picked.value, vscode.ConfigurationTarget.Global)
  })
  command('openLocation', async (id: number) => {
    const at = find(id)?.at
    if (!at) return
    const position = new vscode.Position(at.line, 0)
    await vscode.window.showTextDocument(vscode.Uri.file(at.file), { selection: new vscode.Range(position, position), preserveFocus: true, preview: true })
  })
  command('copyShellSetup', () => {
    const line = process.platform === 'win32' ? `$env:NODE_OPTIONS="$env:NODE_OPTIONS --require ${hook}"; $env:PYTHONPATH="$env:PYTHONPATH;${runtime.python}"` : `export NODE_OPTIONS="$NODE_OPTIONS --require ${quoteOption(hook).replace(/"/g, '\\"')}" PYTHONPATH="\${PYTHONPATH:+$PYTHONPATH:}${runtime.python}"`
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
  command('toggleLogpoint', (line?: unknown) => toggleLogpoint(undefined, typeof line === 'number' ? line : undefined))
  command('toggleTimepoint', () => toggleLogpoint('$time'))
  command('toggleTracepoint', () => toggleLogpoint('$trace'))
  command('toggleCoverage', async () => {
    const on = !points.coverage
    await vscode.workspace.getConfiguration('kunai').update('coverage.enabled', on, vscode.ConfigurationTarget.Global)
    vscode.window.setStatusBarMessage(`Kunai: coverage ${on ? 'on' : 'off'}`, 3000)
  })
  command('togglePredictive', async () => {
    const on = !points.predict
    await vscode.workspace.getConfiguration('kunai').update('predictive.enabled', on, vscode.ConfigurationTarget.Global)
    vscode.window.setStatusBarMessage(`Kunai: predictive logging ${on ? 'on' : 'off'}`, 3000)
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
      { label: '$(watch) Toggle timepoint on this line', run: 'kunai.toggleTimepoint' },
      { label: '$(pinned) Watch this line', run: 'kunai.watch' },
      { label: '$(diff) Compare the value of this line with…', run: 'kunai.compare' },
      { label: '$(history) Change how times are shown', run: 'kunai.timeFormat' },
      { label: points.coverage ? '$(shield) Hide coverage' : '$(shield) Show coverage', run: 'kunai.toggleCoverage' },
      { label: `$(lightbulb) ${points.predict ? 'Hide' : 'Show'} the values around logs (predictive)`, run: 'kunai.togglePredictive' },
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
        const edit = [e.document.uri.fsPath, change.range.start.line, change.range.start.character === 0, change.range.end.line - change.range.start.line, change.text.split('\n').length - 1] as const
        store.edit(...edit)
        map.edit(...edit)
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
