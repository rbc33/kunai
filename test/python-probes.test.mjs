import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { inlineArgs, until, workspace } from './helpers.mjs'

const python = process.env.KUNAI_PYTHON || (process.platform === 'win32' ? 'python' : 'python3')
let version = 0
try {
  version = Number(execFileSync(python, ['-c', 'import sys; print(sys.version_info[1])'], { encoding: 'utf8' }))
} catch {}
const live = version >= 12
const py = (name, files, run, skip) =>
  test(name, { skip: !version ? 'python3 is not installed' : skip }, async (t) => {
    const ws = await workspace(files)
    t.after(() => ws.close())
    await run(ws, t)
  })

const APP = `import json
class User:
    def __init__(self, name):
        self.name = name

    @property
    def loud(self):
        raise RuntimeError('a property ran')

def price(items, tax=0.5, *rest, **more):
    total = 0
    for item in items:
        total += item['n']
        if total > 2:
            big = True
        elif total == 1:
            continue
    first, *others = items
    user = User(
        'Ana'
    )
    items.append({'n': 9})
    try:
        return round(total * tax, 2)
    finally:
        json.dumps(1)

def fails(n):
    x = 1
    x = 1 / n
    return x

items = [{'n': 1}, {'n': 2}]
price(items, x=1)
try:
    fails(0)
except ZeroDivisionError as error:
    pass
double = list(map(lambda n: n * 2, [4]))
def gen():
    for i in range(2):
        got = yield i
g = list(gen())
`

py('python logpoints: a line, a function, conditions and messages', { 'app.py': APP }, async (ws) => {
  const at = async (...points) => {
    ws.store.clear()
    ws.points({ 'app.py': points }, false)
    const { output, code } = await ws.run(python, ['app.py'])
    assert.equal(output, '')
    assert.equal(code, 0)
    return ws.lines().map((l) => l.replace('app.py:', '').replace(' log', ''))
  }
  assert.deepEqual(await at(4), ['4 self.name = Ana'])
  assert.deepEqual(await at(12), ["12 item = {'n': 1}", "12 item = {'n': 2}"])
  assert.deepEqual(await at(13, 14), ['13 total = 1', '14 if total > 2 → False', '13 total = 3', '14 if total > 2 → True'])
  assert.deepEqual(await at(18), ["18 {first: {'n': 1}, others: [{'n': 2}]}"])
  // Any line of a statement of several.
  assert.deepEqual(await at(20), ["20 user = User {name: 'Ana'}"])
  assert.deepEqual(await at(22), ["22 items = [{'n': 1}, {'n': 2}, {'n': 9}]"])
  assert.deepEqual(await at(24), ['24 returns 1.5'])
  // A line that fails has no value.
  assert.deepEqual(await at(29, 30, 31), ['29 x = 1'])
  assert.deepEqual(await at(37), ['37 error = ZeroDivisionError: division by zero', '30 error ZeroDivisionError: division by zero'])
  assert.deepEqual(await at(39), ['39 lambda {n: 4} → 8', '39 double = [8]'])
  assert.deepEqual(await at(42), ['42 got = None', '42 got = None'])
  assert.deepEqual(await at(10), [
    "10 price() {items: [{'n': 1}, {'n': 2}], tax: 0.5, rest: (), more: {'x': 1}}",
    '11 total = 0', "12 item = {'n': 1}", '13 total = 1', '14 if total > 2 → False', '16 if total == 1 → True',
    "12 item = {'n': 2}", '13 total = 3', '14 if total > 2 → True', '15 big = True',
    "18 {first: {'n': 1}, others: [{'n': 2}]}", "19 user = User {name: 'Ana'}", "22 items = [{'n': 1}, {'n': 2}, {'n': 9}]", '26 reached', '24 returns 1.5',
  ])
  assert.deepEqual(await at({ line: 13, message: 'n is {item["n"]} of { {1: total}[1] }!' }), ['13 n is 1 of 0 !', '13 n is 2 of 1 !'])
  assert.deepEqual(await at({ line: 13, condition: 'item["n"] == 2' }), ['13 total = 3'])
  assert.deepEqual(await at({ line: 28, condition: 'n == 0' }), ['28 fails() {n: 0}'])
  assert.match((await at({ line: 13, message: '{nope}' }))[0], /^13 Logpoint failed: NameError/)
  assert.match((await at({ line: 11, message: '$time' }, { line: 18, message: '$time' })).join('|'), /^11 ⏱ start\|18 ⏱ [\d.]+ ms since app\.py:11$/)
  await at({ line: 29, message: '$trace' })
  assert.deepEqual(ws.store.logs[0].trail.map((s) => `${s.at.line + 1} ${s.name}`), ['29 fails', '36 <module>'])
})

py('python coverage', { 'app.py': APP, 'lib.py': '"""Text."""\nX = 1\n\ndef never(a):\n    """Doc."""\n    b: int\n    return a\n', 'main.py': 'import app, lib\nif lib.X: y = 1\n' }, async (ws) => {
  ws.points({}, true, false, true)
  const { output } = await ws.run(python, ['main.py'])
  assert.equal(output, '')
  assert.deepEqual(ws.coverage('lib.py'), { 2: 'full', 4: 'full', 7: 'none' })
  assert.deepEqual(ws.coverage('main.py'), { 1: 'full', 2: 'full' })
  const app = ws.coverage('app.py')
  assert.deepEqual(Object.entries(app).filter(([, v]) => v !== 'full').map(([l]) => l), ['8', '31'])
})

const near = (ws, name) => Object.fromEntries([...ws.store.nearValues(path.join(ws.root, name))].sort((a, b) => a[0] - b[0]).map(([l, all]) => [l + 1, all.map(({ count, values }) => `${values.map(([run, args]) => `${run}: ${inlineArgs(args, 100)}`).join(' | ')} of ${count}`).join(' & ')]))

py('python predictive logging', { 'n.py': `RATE = 2
def price(item):
    base = item['price'] * RATE
    silent = [n * 2 for n in (1, 2)]
    if base > 30:
        print('expensive')
    return base
def quiet(a):
    b = a + 1
    return b
for p in (10, 20):
    price({'price': p})
quiet(1)
` }, async (ws) => {
  ws.points({}, true, true)
  await ws.run(python, ['n.py'])
  assert.deepEqual(ws.lines(), ['n.py:6 log expensive'])
  assert.deepEqual(near(ws, 'n.py'), {
    1: '1: RATE = 2 of 1',
    2: "1: price() {item: {'price': 10}} | 2: price() {item: {'price': 20}} of 2",
    3: '1: base = 20 | 2: base = 40 of 2',
    4: '1: silent = [2, 4] | 2: silent = [2, 4] of 2',
    5: '1: if base > 30 → False | 2: if base > 30 → True of 2',
    7: '1: returns 20 | 2: returns 40 of 2',
    11: '1: p = 10 | 2: p = 20 of 2',
  })
})

py('python logpoints come and go while it runs, also in the main loop, threads and tasks', { 'loop.py': `import asyncio, threading, time
def worker():
    n = 0
    while True:
        n += 1
        time.sleep(0.02)
threading.Thread(target=worker, daemon=True).start()
async def task():
    k = 0
    while True:
        k += 1
        await asyncio.sleep(0.02)
async def main():
    asyncio.create_task(task())
    i = 0
    while True:
        i += 1
        await asyncio.sleep(0.02)
asyncio.run(main())
` }, async (ws) => {
  const child = ws.start(python, ['loop.py'])
  await new Promise((r) => setTimeout(r, 500))
  ws.points({ 'loop.py': [5, 11, 17] }, false)
  await until(() => [5, 11, 17].every((l) => ws.lines().some((x) => x.startsWith(`loop.py:${l} log`))))
  ws.points({}, false)
  await new Promise((r) => setTimeout(r, 700))
  const count = ws.store.logs.length
  await new Promise((r) => setTimeout(r, 300))
  assert.equal(ws.store.logs.length, count)
  assert.equal(child.output, '')
}, !live && 'before 3.12 the program has to start again')

py('python: a file that was saved after it was loaded does not show wrong lines', { 'mod.py': 'def f(n):\n    a = n\n    return a\n', 'main.py': "import time, mod\nfor i in range(400):\n    mod.f(i)\n    j = i\n    time.sleep(0.01)\n" }, async (ws) => {
  ws.start(python, ['main.py'])
  await new Promise((r) => setTimeout(r, 600))
  fs.writeFileSync(path.join(ws.root, 'mod.py'), '# new\ndef f(n):\n    b = 1\n    a = n\n    return a\n')
  ws.points({ 'mod.py': [2, 3], 'main.py': [4] }, false)
  await until(() => ws.lines().some((l) => l.startsWith('main.py:4')))
  assert.ok(!ws.lines().some((l) => l.startsWith('mod.py')))
}, !live && 'before 3.12 the program has to start again')
