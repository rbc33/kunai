import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.KUNAI_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'kunai-home-'))
export const { Evals, Instrumenter, patchRuntime, Probes, expandedLog, trend, inlineLog, prettyLog, inlineArgs, installRuntime, Queries, Resolver, Server, Store } = await import('../dist/test/core.mjs')
export const { hook, mcp, python } = installRuntime(path.resolve(import.meta.dirname, '../dist'))

/** A folder with files, open in a pretend editor. */
export async function workspace(files = {}, folder) {
  const root = folder ?? fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kunai-ws-')))
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
    fs.writeFileSync(path.join(root, name), text)
  }
  const store = new Store(new Resolver([root]))
  const server = new Server([root], 'secret-token', true, (batch, via) => store.add(batch, via), (tool, args) => queries.answer(tool, args))
  const queries = new Queries(store, () => [root])
  await server.start()
  const env = { ...process.env, NODE_OPTIONS: `--require ${hook}`, BUN_OPTIONS: `--preload=${hook}`, PYTHONPATH: path.delimiter + python, KUNAI_DEBUG: '1', PYTHONDONTWRITEBYTECODE: '1' }
  const children = []
  return {
    root, store, server, env,
    start(command, args) {
      const child = spawn(command, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
      child.output = ''
      child.stdout.on('data', (d) => (child.output += d))
      child.stderr.on('data', (d) => (child.output += d))
      child.done = new Promise((r) => child.on('close', r))
      children.push(child)
      return child
    },
    async run(command, args) {
      const child = this.start(command, args)
      const code = await child.done
      await sleep(150)
      return { code, output: child.output }
    },
    /** Sets the breakpoints of the pretend editor: { 'a.js': [3, { line: 4, message }] }. */
    points(files, instrument = true, predict = false, coverage = false) {
      const points = {}
      for (const [name, list] of Object.entries(files)) points[path.join(root, name)] = list.map((p) => (typeof p === 'number' ? { line: p } : p))
      server.configure(true, { version: Date.now() + Math.random(), instrument, predict, coverage, points })
    },
    coverage: (name) => Object.fromEntries([...(store.coverageOf(path.join(root, name)) ?? [])].map(([l, [r, t]]) => [l + 1, r === 0 ? 'none' : r < t ? 'part' : 'full'])),
    /** ["file:line level text"] */
    lines: () => store.logs.map((l) => `${l.at ? `${path.relative(root, l.at.file)}:${l.at.line + 1}` : '-'} ${l.level} ${inlineArgs(l.args, 200)}`),
    close() {
      for (const c of children) try { process.kill(-c.pid, 'SIGKILL') } catch {}
      server.dispose()
    },
  }
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export async function until(check, ms = 8000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await check()) return
    await sleep(40)
  }
  throw new Error('Timed out waiting for ' + check)
}
