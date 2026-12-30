import assert from 'node:assert/strict'
import * as esbuild from 'esbuild'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { test } from 'node:test'
import { Evals, expandedLog, Instrumenter, patchRuntime, Probes, inlineArgs, inlineLog, mcp, prettyLog, sleep, trend, until, workspace } from './helpers.mjs'

const get = (port, url, headers = {}) =>
  new Promise((resolve, reject) => {
    http.get({ port, path: url, headers }, (res) => {
      let body = ''
      res.on('data', (d) => (body += d)).on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }))
    }).on('error', reject)
  })

test('values, formats and levels of a Node program', async (t) => {
  const ws = await workspace({
    'app.js': `const user = { name: 'Ana', tags: ['a', 'b'], when: new Date(0) }
user.self = user
console.log('user', user)
console.warn('%s has %d items', 'cart', 3)
console.error(new Map([[{ id: 1 }, new Set([1, 2])]]))
console.assert(1 === 2, 'math')
console.log({ get secret() { console.log('ran'); return 1 } })
for (let i = 0; i < 3; i++) console.log(i)
`,
  })
  t.after(() => ws.close())
  const { code, output } = await ws.run('node', ['app.js'])
  assert.equal(code, 0)
  assert.match(output, /cart has 3 items/)
  assert.deepEqual(ws.lines(), [
    "app.js:3 log user {name: 'Ana', tags: ['a', 'b'], when: 1970-01-01T00:00:00.000Z, self: [Circular]}",
    'app.js:4 warn cart has 3 items',
    'app.js:5 error Map(1) {{id: 1} => Set(2) {1, 2}}',
    'app.js:6 error Assertion failed math',
    'app.js:7 log {secret: (getter)}',
    'app.js:8 log 0', 'app.js:8 log 1', 'app.js:8 log 2',
  ])
})

test('logs right before process.exit and a crash are not lost, and the crash is unchanged', async (t) => {
  const ws = await workspace({
    'exit.js': "console.log('bye')\nprocess.exit(3)\n",
    'crash.js': "function boom() {\n  throw new TypeError('bad')\n}\nboom()\n",
    'reject.js': "async function f() {\n  throw new Error('late')\n}\nf()\n",
  })
  t.after(() => ws.close())
  assert.equal((await ws.run('node', ['exit.js'])).code, 3)
  const crash = await ws.run('node', ['crash.js'])
  assert.equal(crash.code, 1)
  assert.match(crash.output, /TypeError: bad/)
  await ws.run('node', ['reject.js'])
  await until(() => ws.lines().length === 3)
  assert.deepEqual(ws.lines(), ['exit.js:1 log bye', 'crash.js:2 error TypeError: bad', 'reject.js:2 error Error: late'])
})

test('source maps: compiled TypeScript points to the .ts file', async (t) => {
  const ws = await workspace({ 'src/main.ts': "interface A { x: number }\n\nconst a: A = { x: 1 }\n\nfunction show(v: A): void {\n  console.log('v', v)\n}\nshow(a)\n" })
  t.after(() => ws.close())
  for (const sourcemap of [true, 'inline']) {
    await esbuild.build({ entryPoints: [path.join(ws.root, 'src/main.ts')], outfile: path.join(ws.root, 'out/main.js'), sourcemap, bundle: true, minify: true, platform: 'node' })
    ws.store.clear()
    await ws.run('node', ['out/main.js'])
    assert.deepEqual(ws.lines(), ['src/main.ts:6 log v {x: 1}'])
  }
})

test('a restart replaces the old values', async (t) => {
  const ws = await workspace({ 'a.js': "console.log('one')\n" })
  t.after(() => ws.close())
  await ws.run('node', ['a.js'])
  await ws.run('node', ['a.js'])
  assert.deepEqual(ws.lines(), ['a.js:1 log one'])
  ws.store.preserve = true
  await ws.run('node', ['a.js'])
  assert.equal(ws.lines().length, 2)
})

test('a runaway loop stays bounded and the program finishes', async (t) => {
  const ws = await workspace({ 'loop.js': 'for (let i = 0; i < 20000; i++) console.log(i)\n' })
  t.after(() => ws.close())
  await ws.run('node', ['loop.js'])
  assert.ok(ws.store.logs.length <= 1000)
  assert.equal(ws.lines().at(-1), 'loop.js:1 log 19999')
})

test('fetch: status, body and failures', async (t) => {
  const api = http.createServer((q, r) => { r.writeHead(q.url === '/ok' ? 200 : 404, { 'content-type': 'application/json' }); r.end('{"ok":true}') }).listen(0)
  t.after(() => api.close())
  const base = `http://localhost:${api.address().port}`
  const ws = await workspace({ 'net.mjs': `const r = await fetch('${base}/ok')\nconst body = await r.json()\nawait fetch('${base}/nope')\nif (!body.ok) process.exit(9)\n` })
  t.after(() => ws.close())
  assert.equal((await ws.run('node', ['net.mjs'])).code, 0)
  const lines = ws.lines()
  assert.match(lines[0], /^net\.mjs:1 network GET .*\/ok → 200 · \d+ ms \{ok: true\}$/)
  assert.match(lines[1], /^net\.mjs:3 error GET .*\/nope → 404 Not Found/)
})

test('pages get the client; everything else is untouched', async (t) => {
  const ws = await workspace({
    'server.js': `const http = require('http')
const html = '<!doctype html><html><head><title>ñ</title></head><body>hola</body></html>'
http.createServer((req, res) => {
  if (req.url === '/json') return res.writeHead(200, { 'content-type': 'application/json' }).end('{"a":"<head>"}')
  if (req.url === '/raw') return res.writeHead(200, ['Content-Type', 'text/html', 'Content-Length', String(Buffer.byteLength(html))]).end(html)
  if (req.url === '/csp') res.setHeader('content-security-policy', "script-src 'nonce-abc'")
  res.setHeader('Content-Type', 'text/html; charset=utf-8')
  res.setHeader('Content-Length', Buffer.byteLength(html))
  res.write(html.slice(0, 30)); res.end(html.slice(30))
}).listen(0, function () { console.log(this.address().port) })
`,
  })
  t.after(() => ws.close())
  const child = ws.start('node', ['server.js'])
  await until(() => /\d+\n/.test(child.output))
  const port = Number(child.output)
  const page = { accept: 'text/html,*/*' }
  const tag = '<script data-kunai="auto" src="/__kunai/client.js"></script>'
  for (const url of ['/', '/raw']) {
    const { body, headers } = await get(port, url, page)
    assert.equal(body.replace(tag, ''), '<!doctype html><html><head><title>ñ</title></head><body>hola</body></html>')
    assert.ok(body.includes(tag), url)
    assert.equal(headers['content-length'] ?? String(Buffer.byteLength(body)), String(Buffer.byteLength(body)))
  }
  assert.match((await get(port, '/csp', page)).body, /nonce="abc"><\/script>/)
  assert.equal((await get(port, '/', { accept: '*/*' })).body.includes('__kunai'), false)
  assert.equal((await get(port, '/json', page)).body, '{"a":"<head>"}')
  assert.match((await get(port, '/__kunai/client.js')).body, /sourceMappingURL/)
  const denied = await new Promise((r) => http.request({ port, path: '/__kunai/log', method: 'POST', headers: { 'sec-fetch-site': 'cross-site' } }, (res) => r(res.statusCode)).end('{}'))
  assert.equal(denied, 403)
})

test('the server refuses requests without the token', async (t) => {
  const ws = await workspace()
  t.after(() => ws.close())
  assert.equal((await get(ws.server.port, '/client.js')).status, 403)
  assert.equal((await get(ws.server.port, '/client.js?t=wrong')).status, 403)
  assert.equal((await get(ws.server.port, '/client.js?t=secret-token')).status, 200)
})

test('a program outside known folders is left alone', async (t) => {
  const ws = await workspace()
  t.after(() => ws.close())
  const other = await workspace({ 'x.js': 'console.log(console.log.toString().includes("native"))\nconsole.log(require("http").Server.prototype.hasOwnProperty("emit"))' })
  other.server.dispose()
  fs.rmSync(path.join(process.env.KUNAI_HOME, '.kunai/servers', other.server.id + '.json'))
  const { output } = await other.run('node', ['x.js'])
  assert.equal(output, 'true\nfalse\n')
  assert.equal(other.lines().length + ws.lines().length, 0)
})

test('lines follow edits', async (t) => {
  const ws = await workspace({ 'e.js': "// a\nconsole.log(1)\nconsole.log(2)\n" })
  t.after(() => ws.close())
  await ws.run('node', ['e.js'])
  const file = path.join(ws.root, 'e.js')
  ws.store.edit(file, 0, true, 0, 2) // two lines pasted at the top
  assert.deepEqual(ws.lines().map((l) => l.split(' ')[0]), ['e.js:4', 'e.js:5'])
  ws.store.edit(file, 3, true, 1, 0) // the first log deleted
  assert.deepEqual(ws.lines(), ['e.js:4 log 2'])
  ws.store.edit(file, 3, false, 0, 1) // Enter at the end of the line
  assert.deepEqual(ws.lines(), ['e.js:4 log 2'])
  await sleep(0)
})

test('console.trace shows its callers', async (t) => {
  const ws = await workspace({ 'tr.js': "function inner() {\n  console.trace('here')\n}\nfunction outer() {\n  inner()\n}\nouter()\n" })
  t.after(() => ws.close())
  await ws.run('node', ['tr.js'])
  const [log] = ws.store.logs
  assert.equal(inlineLog(log, 200), 'here ← outer tr.js:5 ← tr.js:7')
  assert.match(prettyLog(log), /^here\n    at inner \(tr\.js:2\)\n    at outer \(tr\.js:5\)\n/)
})

test('fetch shows what was sent, and still sends it', async (t) => {
  const api = http.createServer((q, r) => { let b = ''; q.on('data', (d) => (b += d)).on('end', () => { r.setHeader('content-type', 'application/json'); r.end(JSON.stringify({ got: b.length })) }) }).listen(0)
  t.after(() => api.close())
  const ws = await workspace({ 'p.mjs': `const u = 'http://localhost:${api.address().port}/'
await fetch(u, { method: 'POST', body: JSON.stringify({ a: 1 }) })
const f = new FormData(); f.set('name', 'Ana'); f.set('pic', new File(['abc'], 'x.png'))
await fetch(u, { method: 'POST', body: f })
await fetch(u, { method: 'PUT', body: new URLSearchParams({ q: 'z' }) })
` })
  t.after(() => ws.close())
  await ws.run('node', ['p.mjs'])
  const lines = ws.lines()
  assert.match(lines[0], /^p\.mjs:2 network POST .* \{sent: \{a: 1\}, received: \{got: 7\}\}$/)
  assert.match(lines[1], /sent: \{name: 'Ana', pic: File x\.png \(3 bytes\)\}, received/)
  assert.match(lines[2], /^p\.mjs:5 .*sent: \{q: 'z'\}, received: \{got: 3\}/)
})

/** Talks to the MCP server as an agent does. */
function agent(t, cwd, env) {
  const child = spawn('node', [mcp], { cwd, env, stdio: ['pipe', 'pipe', 'inherit'] })
  t.after(() => child.kill())
  const waiting = new Map()
  let rest = ''
  child.stdout.on('data', (d) => {
    const lines = (rest + d).split('\n')
    rest = lines.pop()
    for (const line of lines) { const m = JSON.parse(line); waiting.get(m.id)?.(m) }
  })
  let id = 0
  const rpc = (method, params) => new Promise((resolve) => { waiting.set(++id, resolve); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n') })
  const call = async (name, args = {}) => { const { result } = await rpc('tools/call', { name, arguments: args }); return (result.isError ? 'ERROR ' : '') + result.content[0].text }
  return { rpc, call }
}

test('MCP: logs, values, errors and waiting', async (t) => {
  const ws = await workspace({
    'src/a.js': `const order = { id: 7, items: [{ sku: 'kunai', price: 14 }], note: 'x'.repeat(900) }
console.log('order', order)
console.log('tick'); console.log('tick')
function pay() { throw new Error('no funds') }
try { pay() } catch (e) { console.error('failed', e) }
setTimeout(() => console.log('later'), 1500)
`,
  })
  t.after(() => ws.close())
  const { call } = agent(t, path.join(ws.root, 'src'), ws.env)
  assert.match(await call('get_logs'), /^No logs yet/)
  const child = ws.start('node', ['src/a.js'])
  await until(() => ws.store.logs.length >= 5)
  const all = await call('get_logs')
  assert.match(all, /^#1 \d\d:\d\d:\d\d node log src\/a\.js:2  order \{id: 7/)
  assert.match(all, /src\/a\.js:3 ×2  tick/)
  assert.match(all, /error src\/a\.js:5  failed Error: no funds\n    at pay \(src\/a\.js:4\)\n/)
  assert.match(all, /error thrown here src\/a\.js:4/)
  assert.equal(await call('get_value', { id: 1, path: 'items[0].price' }), '14')
  assert.ok((await call('get_value', { id: 1 })).includes('x'.repeat(900)))
  assert.match(await call('get_value', { id: 1, path: 'items[0].cost' }), /^ERROR #1 has nothing at .* Keys there: sku, price$/)
  assert.match(await call('get_logs', { file: 'a.js', line: 3, search: 'TICK' }), /^#\d+ .*tick\nLast log/)
  assert.match(await call('get_logs', { level: 'network' }), /^None of the \d+ logs match/)
  const last = Number(/Last log: #(\d+)/.exec(all)[1])
  assert.match(await call('wait_for_logs', { after: last, search: 'later' }), /src\/a\.js:6  later/)
  assert.match(await call('wait_for_logs', { search: 'never', timeout_seconds: 1 }), /^Nothing matched in 1 seconds/)
  await child.done
  assert.match(await call('clear_logs'), /^Cleared/)
  assert.equal(ws.store.logs.length, 0)
})

test('MCP: both generations of the protocol, and its errors', async (t) => {
  const ws = await workspace()
  t.after(() => ws.close())
  const { rpc, call } = agent(t, ws.root, ws.env)
  const old = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } })
  assert.equal(old.result.protocolVersion, '2025-06-18')
  assert.equal((await rpc('tools/list')).result.resultType, undefined)
  const _meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} }
  assert.deepEqual((await rpc('server/discover', { _meta })).result.supportedVersions, ['2026-07-28'])
  const { result } = await rpc('tools/list', { _meta })
  assert.equal(result.resultType, 'complete')
  assert.equal(result.tools.length, 6)
  assert.equal((await rpc('tools/list', { _meta: { ..._meta, 'io.modelcontextprotocol/protocolVersion': '2099-01-01' } })).error.code, -32022)
  assert.equal((await rpc('nope')).error.code, -32601)
  assert.match(await call('get_logs', { folder: '/somewhere/else' }), /^ERROR Kunai is not running for \/somewhere\/else/)
  assert.match(await call('get_logs', { folder: path.dirname(ws.root) }), /^(No logs yet|ERROR Several projects)/)
})

const SHOP = `function price(item, rate = 0.21) {
  const base = item.price
  if (base > 100) {
    return 0
  }
  return base * (1 + rate)
}
const items = [{ price: 10 }, { price: 20 }]
let total = 0
for (const item of items) {
  total += price(item)
}
const names = items.map((i) => i.price)
`

for (const [kind, name] of [['CommonJS', 'shop.js'], ['ES module', 'shop.mjs']]) {
  test(`logpoints show the value of a line: ${kind}`, async (t) => {
    const ws = await workspace({ [name]: SHOP + "console.log('end', total)\n" })
    t.after(() => ws.close())
    ws.points({ [name]: [2, 3, 6, 8, 10, 11] })
    const { code, output } = await ws.run('node', [name])
    assert.equal(code, 0, output)
    assert.match(output, /^end 36\.3/)
    assert.deepEqual(ws.lines().map((l) => l.replace(/^.*?:(\d+) log /, '$1 ')), [
      '8 items = [{price: 10}, {price: 20}]',
      '10 item = {price: 10}', '2 base = 10', '3 if base > 100 → false', '6 returns 12.1', '11 total = 12.1',
      '10 item = {price: 20}', '2 base = 20', '3 if base > 100 → false', '6 returns 24.2', '11 total = 36.3',
      '14 end 36.3',
    ])
  })
}

test('logpoints: a whole function, messages, conditions, and a line inside a statement', async (t) => {
  const ws = await workspace({ 'a.js': SHOP + "const obj = {\n  a: 1,\n  b: 2,\n}\n" })
  t.after(() => ws.close())
  const run = async (points) => { ws.store.clear(); ws.points({ 'a.js': points }); await ws.run('node', ['a.js']); return ws.lines().map((l) => l.replace(/^.*?:(\d+) log /, '$1 ')) }
  assert.deepEqual((await run([1])).slice(0, 4), ['1 price() {item: {price: 10}, rate: 0.21}', '2 base = 10', '3 if base > 100 → false', '6 returns 12.1'])
  assert.deepEqual(await run([{ line: 2, message: 'price {item.price} and {base * 2}' }]), ['2 price 10 and 20', '2 price 20 and 40'])
  assert.deepEqual(await run([{ line: 2, condition: 'base > 15' }]), ['2 reached'])
  assert.deepEqual(await run([{ line: 2, message: 'big {base}', condition: 'base > 15' }]), ['2 big 20'])
  assert.deepEqual(await run([{ line: 2, message: 'broken {nope.x}' }]), ['2 Logpoint failed: nope is not defined', '2 Logpoint failed: nope is not defined'])
  assert.deepEqual(await run([15]), ['14 obj = {a: 1, b: 2}'])
  assert.deepEqual(await run([]), [])
})

test('logpoints change while the program runs, and leave with their breakpoint', async (t) => {
  const ws = await workspace({ 'live.js': "let n = 0\nsetInterval(() => {\n  n++\n  const double = n * 2\n}, 30)\n" })
  t.after(() => ws.close())
  ws.points({})
  ws.start('node', ['live.js'])
  await sleep(500)
  assert.deepEqual(ws.lines(), [])
  ws.points({ 'live.js': [4] })
  await until(() => ws.lines().some((l) => /^live\.js:4 log double = \d+$/.test(l)))
  ws.points({})
  await sleep(700)
  const count = ws.lines().length
  await sleep(200)
  assert.equal(ws.lines().length, count)
  ws.store.keepPoints(() => false)
  assert.equal(ws.lines().length, 0)
})

test('coverage: what ran, what did not, and nothing for a program without probes', async (t) => {
  const ws = await workspace({ 'c.js': SHOP + "if (total) total++; else total--\nconsole.log('done')\n" })
  t.after(() => ws.close())
  ws.points({})
  await ws.run('node', ['c.js'])
  assert.deepEqual(ws.coverage('c.js'), { 1: 'full', 2: 'full', 3: 'full', 4: 'none', 6: 'full', 8: 'full', 9: 'full', 10: 'full', 11: 'full', 13: 'full', 14: 'part', 15: 'full' })
  ws.points({}, false)
  await ws.run('node', ['c.js'])
  assert.deepEqual(ws.coverage('c.js'), {})
})

test('logpoints in TypeScript, compiled or run by Node, keep their lines and the stacks', async (t) => {
  const code = "interface A { x: number }\n\nconst a: A = { x: 1 }\nfunction fail(v: A): never {\n  throw new Error('no ' + v.x)\n}\ntry { fail(a) } catch (e) { console.error(e) }\nexport {}\n"
  const ws = await workspace({ 'src/m.ts': code })
  t.after(() => ws.close())
  await esbuild.build({ entryPoints: [path.join(ws.root, 'src/m.ts')], outfile: path.join(ws.root, 'out/m.js'), sourcemap: true, bundle: true, platform: 'node' })
  ws.points({ 'src/m.ts': [3, 5] })
  for (const args of [['out/m.js'], ['--experimental-strip-types', 'src/m.ts']]) {
    ws.store.clear()
    const { output } = await ws.run('node', args)
    const lines = ws.lines()
    assert.equal(lines[0], 'src/m.ts:3 log a = {x: 1}', args + output)
    assert.match(lines[1], /^src\/m\.ts:5 log throws Error: no 1/)
    assert.match(lines[2], /^src\/m\.ts:7 error Error: no 1/)
    assert.match(lines[3], /^src\/m\.ts:5 error Error: no 1/)
  }
})

test('functions that run elsewhere have no probes', async (t) => {
  const ws = await workspace({ 'p.js': "const page = { evaluate: (f) => new Function('return (' + f + ')()')() }\nconst n = page.evaluate(() => {\n  const x = 41\n  return x + 1\n})\nconsole.log(n)\n" })
  t.after(() => ws.close())
  ws.points({ 'p.js': [2] })
  await ws.run('node', ['p.js'])
  assert.deepEqual(ws.lines(), ['p.js:2 log n = 42', 'p.js:6 log 42'])
})

test('timepoints and tracepoints work at once, on any kind of line', async (t) => {
  const ws = await workspace({ 'tm.js': "function work() {\n  const end = Date.now() + 60\n  while (Date.now() < end);\n}\nfunction run() {\n  console.log('a')\n  work()\n  console.log('b')\n}\nsetInterval(run, 150)\n" })
  t.after(() => ws.close())
  ws.points({})
  ws.start('node', ['tm.js'])
  await until(() => ws.lines().length >= 2)
  ws.points({ 'tm.js': [{ line: 6, message: '$time' }, { line: 8, message: '$time' }, { line: 4 - 2, message: '$trace' }] })
  await until(() => ws.lines().filter((l) => l.includes('⏱')).length >= 4)
  const times = ws.lines().filter((l) => l.includes('⏱'))
  const ms = times.map((l) => /^tm\.js:8 log ⏱ (\d+) ms since tm\.js:6$/.exec(l)).filter(Boolean).map((m) => Number(m[1]))
  assert.ok(ms.length && ms.every((n) => n >= 59 && n < 130), times.join('\n'))
  const trace = ws.store.logs.find((l) => l.method === 'trace')
  assert.equal(inlineLog(trace, 200), 'Trace ← run tm.js:7')
  assert.equal(trace.trail[0].name, 'work')
})

test('comparing and trends', () => {
  const o = (total) => ({ method: 'log', args: [{ t: 'string', v: 'cart' }, { t: 'object', c: 'Object', p: [['total', { t: 'prim', v: total }], ['items', { t: 'array', c: 'Array', n: 2, p: [{ t: 'string', v: 'a' }, { t: 'object', c: 'Item', p: [] }] }]] }] })
  assert.equal(expandedLog(o('3')), "cart\n{\n  total: 3,\n  items: [\n    'a',\n    Item {},\n  ],\n}\n")
  const n = (v) => ({ method: 'log', args: [{ t: 'text', v: 'x =' }, { t: 'prim', v }] })
  assert.equal(trend(['1', '1', '2', '5'].map(n)), '1 → 2 → 5')
  assert.equal(trend(['1', '2', '3', '4', '5', '6'].map(n)), '… → 2 → 3 → 4 → 5 → 6')
  assert.equal(trend(['1', '1'].map(n)), '')
  assert.equal(trend([o('1'), o('2')]), '')
})

test('a callback inside a line does not hide the value of the line', async (t) => {
  const ws = await workspace({ 'r.js': "function sum(list) {\n  const total = list.reduce((a, b) => a + b, 0)\n  return total\n}\nsum([1, 2, 3])\n" })
  t.after(() => ws.close())
  for (const line of [2, 1]) {
    ws.store.clear()
    ws.points({ 'r.js': [line] })
    await ws.run('node', ['r.js'])
    const want = ['r.js:2 log total = 6']
    assert.deepEqual(ws.lines(), line === 2 ? want : ['r.js:1 log sum() {list: [1, 2, 3]}', ...want, 'r.js:3 log returns 6'])
  }
})

/** Runs instrumented code here and returns what its logpoints said. */
function evaluate(code, root, points) {
  const said = []
  const probes = new Probes((e) => said.push(`${path.relative(root, e.at.file)}:${e.at.line} ${inlineLog(e, 100)}`), () => {})
  probes.apply({ version: 1, instrument: true, points: Object.fromEntries(Object.entries(points).map(([f, lines]) => [path.join(root, f), lines.map((line) => ({ line }))])) })
  globalThis.__kunaiProbes = probes.make
  try { (0, eval)(code) } finally { delete globalThis.__kunaiProbes }
  return said
}

test('webpack modules inside eval, with and without a source map', async (t) => {
  const source = "import { k } from './k'\n\nexport function area(r) {\n  const a = k * r\n  return a\n}\narea(2)\n"
  const ws = await workspace({ 'src/m.js': source, 'src/k.js': 'export const k = 3\n' })
  t.after(() => ws.close())
  const body = "__webpack_require__.r(__webpack_exports__);\n/* harmony import */ var _k = { k: 3 };\n\n\nfunction area(r) {\n  const a = _k.k * r\n  return a\n}\narea(2)\n"
  const { map } = await esbuild.transform(source, { sourcefile: './src/m.js', sourcemap: 'external', format: 'esm' })
  const wrap = (text) => `var __webpack_exports__ = {}, __webpack_require__ = { r() {} };\neval(${JSON.stringify(`{${text}\n\n//# sourceURL=webpack-internal:///./src/m.js\n}`)})`
  const ins = new Instrumenter([ws.root])
  const run = (code) => evaluate(ins.run({ code, name: path.join(ws.root, 'dist/main.js'), cwd: ws.root, points: {} }), ws.root, { 'src/m.js': [4, 5] })
  const want = ['src/m.js:4 a = 6', 'src/m.js:5 returns 6']
  assert.deepEqual(run(wrap(body)), want)
  const { code } = await esbuild.transform(source.replace("import { k } from './k'", 'const k = 3   '), { sourcefile: './src/m.js', sourcemap: 'inline', format: 'esm' })
  assert.ok(map)
  assert.deepEqual(run(wrap(code.replace(/^export .*;$/m, '').replace(/export \{[^}]*\};?/, ''))), want)
  // A module of a library stays as it is.
  assert.equal(ins.run({ code: wrap(body).replaceAll('./src/m.js', './node_modules/m/m.js'), name: path.join(ws.root, 'dist/x.js'), cwd: ws.root, points: {} }), undefined)
})

test('bundles whose source map is another file of the server', async (t) => {
  const ws = await workspace({
    'src/a.ts': "import { twice } from './b'\nconst n: number = twice(4)\nconsole.log(n)\n",
    'src/b.ts': 'export function twice(x: number): number {\n  const y = x * 2\n  return y\n}\n',
    'server.js': "const http = require('http'), fs = require('fs')\nhttp.createServer((q, r) => { const f = 'out' + q.url; if (!fs.existsSync(f)) return r.writeHead(404).end(); r.setHeader('content-type', f.endsWith('.js') ? 'text/javascript' : 'application/json'); fs.createReadStream(f).pipe(r) }).listen(0, function () { console.log(this.address().port) })\n",
  })
  t.after(() => ws.close())
  await esbuild.build({ entryPoints: [path.join(ws.root, 'src/a.ts')], outfile: path.join(ws.root, 'out/app.js'), bundle: true, sourcemap: true })
  ws.points({ 'src/a.ts': [2] })
  const child = ws.start('node', ['server.js'])
  await until(() => /\d+\n/.test(child.output))
  const { body, headers } = await get(Number(child.output), '/app.js', { 'sec-fetch-dest': 'script' })
  assert.equal(headers['content-length'], String(Buffer.byteLength(body)))
  assert.deepEqual(evaluate(body, ws.root, { 'src/a.ts': [2], 'src/b.ts': [2] }), ['src/b.ts:2 y = 8', 'src/a.ts:2 n = 8'])
  const map = JSON.parse(Buffer.from(/base64,(\S+)/.exec(body)[1], 'base64'))
  assert.equal(map.sources.length, 2)
})

test("Turbopack's hot updates keep their source maps", async (t) => {
  assert.match(patchRuntime('function _eval({ code, url, map }) {\n  code += url;\n  return eval(code);\n}'), /return eval\(\(globalThis\.__kunaiEval\|\|/)
  assert.match(patchRuntime('function inlineSourcemaps(entry) {\n  let code = entry.code\n  return code;\n}'), /return \(globalThis\.__kunaiEval/)
  assert.equal(patchRuntime('function other() { return code; }'), 'function other() { return code; }')
  const ws = await workspace({ 'app/p.tsx': '\n\n\nconsole.log(1)\n' })
  t.after(() => ws.close())
  const { map } = await esbuild.transform('\n\n\nconsole.log(1)\n', { sourcefile: `file://${ws.root}/app/p.tsx`, sourcemap: 'external' })
  const url = 'http://localhost:9/_next/static/chunks/x.js?id=%5Bproject%5D/app/p.tsx+(ecmascript)'
  const evals = new Evals()
  evals.add(`console.log(1);\n\n//# sourceURL=${url}\n//# sourceMappingURL=data:application/json;charset=utf-8;base64,${Buffer.from(map).toString('base64')}`)
  const stack = `Error\n    at Page (${url}:1:9)`
  const session = { id: 's', key: 'http://localhost:9#t', kind: 'browser', name: 'x' }
  await ws.store.add({ id: '1', session, entries: [{ level: 'log', method: 'log', args: [{ t: 'prim', v: '1' }], stack, time: 0 }], evals: evals.of([stack]) })
  assert.deepEqual(ws.lines(), ['app/p.tsx:4 log 1'])
})

const NEAR = `const RATE = 2
function price(item) {
  const base = item.price * RATE
  const silent = [1, 2].map((n) => n * 2)
  if (base > 30) {
    console.log('expensive')
  }
  return base
}
function quiet(a) {
  const b = a + 1
  return b
}
for (const p of [10, 20]) price({ price: p })
quiet(1)
`
const near = (ws, name) => Object.fromEntries([...ws.store.nearValues(path.join(ws.root, name))].sort((a, b) => a[0] - b[0]).map(([l, all]) => [l + 1, all.map(({ count, values }) => `${values.map(([run, args]) => `${run}: ${inlineArgs(args, 100)}`).join(' | ')} of ${count}`).join(' & ')]))

test('predictive logging keeps what is around logs, and only that', async (t) => {
  const ws = await workspace({ 'n.js': NEAR })
  t.after(() => ws.close())
  ws.points({}, true, true)
  await ws.run('node', ['n.js'])
  assert.deepEqual(ws.lines(), ['n.js:6 log expensive'])
  assert.deepEqual(near(ws, 'n.js'), {
    1: '1: RATE = 2 of 1',
    2: '1: price() {item: {price: 10}} | 2: price() {item: {price: 20}} of 2',
    3: '1: base = 20 | 2: base = 40 of 2',
    4: '1: silent = [2, 4] | 2: silent = [2, 4] of 2',
    5: '1: if base > 30 → false | 2: if base > 30 → true of 2',
    8: '1: returns 20 | 2: returns 40 of 2',
    14: '1: price({ price: p }) → 20 | 2: price({ price: p }) → 40 of 2',
    15: '1: quiet(1) → 2 of 1',
  })
  const { call } = agent(t, ws.root, ws.env)
  assert.match(await call('get_nearby_values', { file: 'n.js' }), /^n\.js\n1: RATE = 2\n2: price\(\) \{item: \{price: 20\}\}\n3: base = 40\n/)
  assert.equal(await call('get_nearby_values', { file: 'n.js', line: 3 }), 'n.js\n3: (run 1 of 2) base = 20\n    (run 2 of 2) base = 40')
  assert.match(await call('get_nearby_values', { file: 'other.js' }), /^ERROR No nearby values in other\.js\. There are in: n\.js/)
  // Lines move with the editor, and a line that changes loses its value.
  const file = path.join(ws.root, 'n.js')
  ws.store.edit(file, 0, true, 0, 1)
  ws.store.edit(file, 3, false, 0, 0)
  assert.deepEqual(Object.keys(near(ws, 'n.js')), ['2', '3', '5', '6', '9', '15', '16'])
  // A logpoint has the same effect as a console.log.
  ws.points({ 'n.js': [11] }, true, true)
  await ws.run('node', ['n.js'])
  assert.equal(near(ws, 'n.js')[10], '1: quiet() {a: 1} of 1')
  assert.equal(near(ws, 'n.js')[11], undefined)
  ws.points({})
  await ws.run('node', ['n.js'])
  assert.deepEqual(near(ws, 'n.js'), {})
})

test('predictive logging stays cheap in a hot loop and goes with the program', async (t) => {
  const ws = await workspace({ 'hot.js': "const big = Array.from({ length: 200 }, (_, i) => ({ i }))\nfunction f(n) {\n  const twice = n * 2\n  const copy = big.slice()\n  if (n < 0) console.log(n)\n  return twice\n}\nconst t = Date.now()\nfor (let i = 0; i < 200000; i++) f(i)\nconsole.log(Date.now() - t)\nsetInterval(() => {}, 1000)\n" })
  t.after(() => ws.close())
  ws.points({}, true, true)
  ws.start('node', ['hot.js'])
  await until(() => ws.lines().length === 1 && near(ws, 'hot.js')[3])
  assert.ok(Number(/log (\d+)/.exec(ws.lines()[0])[1]) < 1500, ws.lines()[0])
  assert.match(near(ws, 'hot.js')[3], /\| 200000: twice = 399998 of 200000$/)
  // A big object may be older, and says so.
  assert.match(near(ws, 'hot.js')[4], / of 200000$/)
  ws.points({}, true, false)
  await until(() => !Object.keys(near(ws, 'hot.js')).length)
})

// Compares like React: nothing on the first render, then next[i] with previous[i] up to the first change.
const REACT = `
const slots = new Map()
let slot = 0, owner
const same = (next, prev) => { for (let i = 0; i < prev.length && i < next.length; i++) if (!Object.is(next[i], prev[i])) return false; return true }
function useMemo(make, deps) { const key = owner + slot++, old = slots.get(key); if (old && same(deps, old.deps)) return old.value; const value = make(); slots.set(key, { value, deps }); return value }
const useEffect = (run, deps) => { const key = owner + slot++, old = slots.get(key); const again = !old || !same(deps, old.deps); slots.set(key, { deps }); if (again) run() }
const useCallback = (f, deps) => useMemo(() => f, deps)
const render = (who, props) => { owner = who; slot = 0; return App(props) }
`

test('a logpoint on a React hook tells which dependency changed, for each component', async (t) => {
  const app = "import { useCallback, useEffect, useMemo, render } from './react.mjs'\nexport function App({ id, user }) {\n  const name = useMemo(() => user.name + id, [user, id])\n  useEffect(() => {\n    void name\n  }, [id, user.name])\n  const save = useCallback(() => id, [id])\n  useEffect(() => {}, [save])\n}\n"
  const run = "import { render } from './react.mjs'\nimport { App } from './app.mjs'\nglobalThis.App = App\nglobalThis.document = {}\nrender('a', { id: 1, user: { name: 'Ana' } })\nrender('b', { id: 7, user: { name: 'Bo' } })\nawait 1\nrender('a', { id: 1, user: { name: 'Ana' } })\nrender('b', { id: 8, user: { name: 'Bo' } })\nawait 1\nrender('a', { id: 1, user: { name: 'Eva' } })\n"
  const ws = await workspace({ 'react.mjs': REACT + 'export { useCallback, useEffect, useMemo, render }\n', 'app.mjs': app, 'run.mjs': run })
  t.after(() => ws.close())
  const hooks = async (...points) => {
    ws.store.clear()
    ws.points({ 'app.mjs': points })
    const { output } = await ws.run('node', ['run.mjs'])
    assert.equal(output, '')
    return ws.lines().filter((l) => l.includes('↻')).map((l) => l.replace('app.mjs:', '').replace(' log ↻', ''))
  }
  assert.deepEqual(await hooks(3), [
    "3 useMemo · first render {user: {name: 'Ana'}, id: 1}",
    "3 useMemo · first render {user: {name: 'Bo'}, id: 7}",
    "3 useMemo · user is a new object with the same content {name: 'Ana'}",
    "3 useMemo · user is a new object with the same content {name: 'Bo'} · id 7 → 8",
    "3 useMemo · user {name: 'Ana'} → {name: 'Eva'}",
  ])
  // On the line of the hook, or on the one with the dependencies.
  for (const line of [4, 6]) {
    assert.deepEqual(await hooks(line), [
      `${line} useEffect · first render {id: 1, user.name: 'Ana'}`.replace('user.name', '"user.name"'),
      `${line} useEffect · first render {id: 7, user.name: 'Bo'}`.replace('user.name', '"user.name"'),
      `${line} useEffect · id 7 → 8`,
      `${line} useEffect · user.name 'Ana' → 'Eva'`,
    ])
  }
  assert.equal((await hooks(8)).pop(), '8 useEffect · save is a new function')
  // StrictMode renders twice: what the second one is compared with is not news.
  fs.writeFileSync(path.join(ws.root, 'run.mjs'), run + "await 1\nrender('a', { id: 2, user: { name: 'Eva' } })\nrender('a', { id: 2, user: { name: 'Eva' } })\n")
  assert.equal((await hooks(3)).pop(), "3 useMemo · user is a new object with the same content {name: 'Eva'} · id 1 → 2")
  // The first line of the component has them all.
  assert.deepEqual([...new Set((await hooks(2)).map((l) => l[0]))], ['3', '4', '7', '8'])
  // Close to a logpoint, without one of their own.
  ws.store.clear()
  ws.points({ 'app.mjs': [5] }, true, true)
  await ws.run('node', ['run.mjs'])
  assert.match(near(ws, 'app.mjs')[3], /returns 'Ana1'|returns Ana1/)
  assert.match(near(ws, 'app.mjs')[7], /^1: ↻ useCallback · first render \{id: 1\} \| 2: .* \| 3: ↻ useCallback · id 7 → 8 \| 4: ↻ useCallback · id 1 → 2 of 4 & /)
})

test("Vue's elements and components", async (t) => {
  const ws = await workspace({ 'v.js': "const instance = new Proxy({}, { has: (o, k) => /^\\$(el|props|options)$/.test(k), get: (o, k) => (k === '$options' ? { __name: 'App' } : undefined), ownKeys() { process.stdout.write('LISTED'); return [] } })\nconsole.log({ __v_isVNode: true, type: 'p', props: { id: 'a' }, children: 'hi', ctx: { proxy: instance } })\nsetTimeout(() => console.log('%s', ''), 1)\n" })
  t.after(() => ws.close())
  await ws.run('node', ['v.js'])
  assert.equal(ws.lines()[0], "v.js:2 log <p> {id: 'a', children: 'hi'}")
})

test('a request that repeats is one, and is shown where it was asked for', async (t) => {
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(req.url.startsWith('/config') ? { a: 1 } : req.url.startsWith('/clock') ? { at: Math.random() } : { used: 0 }))
  }).listen(0)
  await new Promise((r) => server.once('listening', r))
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address().port}`
  const ws = await workspace({
    'api.mjs': `const req = async (url) => {\n  const res = await fetch('${base}' + url)\n  return res.json()\n}\nexport const status = () => req('/status?t=' + Math.random())\nexport const clock = () => req('/clock')\nexport const config = () => req('/config')\n`,
    'main.mjs': "import { clock, config, status } from './api.mjs'\nawait config()\nfor (let i = 0; i < 40; i++) {\n  await status()\n  await clock()\n}\nconsole.log('done')\n",
  })
  t.after(() => ws.close())
  let loud = 0, quiet = 0
  ws.store.onChange((q) => (q ? quiet++ : loud++))
  await ws.run('node', ['main.mjs'])
  const of = (name) => ws.store.logs.filter((l) => l.request?.endsWith(name))
  assert.equal(of('/config').length, 1)
  // The same answer is counted, a different one is kept, up to a limit.
  assert.equal(of('/status').reduce((n, l) => n + (l.times ?? 1), 0), 40)
  assert.ok(of('/status').length <= 5)
  assert.equal(of('/clock').length, 20)
  assert.ok(ws.store.polling(of('/status')[0]) && !ws.store.polling(of('/config')[0]))
  assert.deepEqual(of('/config')[0].callers.map((c) => `${path.basename(c.file)}:${c.line + 1}`), ['api.mjs:7', 'main.mjs:2'])
  assert.ok(ws.lines().some((l) => l === 'main.mjs:7 log done'))
  ws.store.ignore = ['/clock']
  ws.store.dropIgnored()
  assert.equal(of('/clock').length, 0)
  await ws.run('node', ['main.mjs'])
  assert.equal(of('/clock').length, 0)
  // One more of the same does not draw everything again. Something new does.
  const { session, args } = of('/status')[0]
  const again = (id, extra) => ws.store.add({ id, session, entries: [{ level: 'network', method: 'fetch', args: [...args, ...extra], stack: `Error\n    at req (${path.join(ws.root, 'api.mjs')}:2:21)`, time: Date.now() }] })
  loud = quiet = 0
  await again('x1', [])
  assert.deepEqual([loud, quiet], [0, 1])
  ws.store.ignore = []
  await ws.store.add({ id: 'x2', session, entries: [{ level: 'log', method: 'log', args: [{ t: 'string', v: 'new' }], stack: `Error\n    at ${path.join(ws.root, 'main.mjs')}:7:1`, time: Date.now() }] })
  assert.deepEqual([loud, quiet], [1, 1])
})
