import assert from 'node:assert/strict'
import * as esbuild from 'esbuild'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { test } from 'node:test'
import { inlineLog, prettyLog, sleep, until, workspace } from './helpers.mjs'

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
