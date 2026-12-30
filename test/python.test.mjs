import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { prettyLog, sleep, until, workspace } from './helpers.mjs'

const python = process.env.KUNAI_PYTHON || (process.platform === 'win32' ? 'python' : 'python3')
let missing = false
try {
  execFileSync(python, ['--version'])
} catch {
  missing = 'python3 is not installed'
}
const py = (name, files, run) =>
  test(name, { skip: missing }, async (t) => {
    const ws = await workspace(files)
    t.after(() => ws.close())
    await run(ws, t)
  })

py('print: values, places and what is left out', {
  'app.py': `import sys, json
from collections import namedtuple, OrderedDict
from enum import Enum
class Color(Enum):
    RED = 1
class User:
    def __init__(self, name):
        self.name = name
        self.friends = [self]
    @property
    def secret(self):
        print('ran a property')
Point = namedtuple('Point', 'x y')
print('hello', 3, True, None, 1.5)
print({'a': [1, 2], 'b c': (1,)}, {1: 'x'}, {3}, sep=' | ')
print(User('Ana'), Point(1, 2), Color.RED)
print(b'hi', User, len, lambda: 1)
print()
print('100%d', 'oops', file=sys.stderr)
print('to a file', file=open('out.txt', 'w'))
def f(n):
    print(
        'deep', n
    )
[f(i) for i in range(2)]
`,
}, async (ws) => {
  const { output, code } = await ws.run(python, ['app.py'])
  assert.equal(code, 0, output)
  assert.deepEqual(ws.lines(), [
    'app.py:14 log hello 3 True None 1.5',
    "app.py:15 log {'a': [1, 2], 'b c': (1,)} {1: 'x'} {3}",
    "app.py:16 log User {name: 'Ana', friends: [[Circular]]} Point {x: 1, y: 2} Color.RED",
    "app.py:17 log b'hi' class User def len def <lambda>",
    'app.py:19 warn 100%d oops',
    'app.py:22 log deep 0',
    'app.py:22 log deep 1',
  ])
  // The program prints the same as always.
  assert.equal(output.split('\n')[1], "{'a': [1, 2], 'b c': (1,)} | {1: 'x'} | {3}")
  assert.ok(!output.includes('ran a property'))
})

py('errors: uncaught, logged, in threads and with a cause', {
  'lib/work.py': "def divide(a, b):\n    return a / b\n",
  'app.py': `import logging, threading, traceback
from lib.work import divide
log = logging.getLogger('app')
log.info('not shown: the level is warning')
log.warning('user %s', 'Ana')
try:
    divide(1, 0)
except ZeroDivisionError:
    log.exception('failed')
    traceback.print_exc()
threading.Thread(target=lambda: divide(2, 0)).start()
threading.Event().wait(0.1)
try:
    divide(3, 0)
except ZeroDivisionError as e:
    error = ValueError('bad input')
    error.code = 7
    raise error from e
`,
}, async (ws) => {
  const { output, code } = await ws.run(python, ['app.py'])
  assert.equal(code, 1)
  assert.match(output, /ValueError: bad input\n/)
  assert.deepEqual(ws.lines(), [
    'app.py:5 warn user Ana',
    'app.py:9 error failed ZeroDivisionError: division by zero',
    'lib/work.py:2 error ZeroDivisionError: division by zero',
    'app.py:10 error ZeroDivisionError: division by zero',
    'lib/work.py:2 error ZeroDivisionError: division by zero',
    'lib/work.py:2 error ZeroDivisionError: division by zero',
    'app.py:18 error ValueError: bad input',
  ])
  const last = ws.store.logs.at(-1)
  assert.match(prettyLog(last), /^ValueError: bad input\n {2}File ".*app\.py", line 18, in <module>\n {2}code: 7\n {2}cause: ZeroDivisionError/)
  assert.deepEqual(ws.store.logs[5].frames.map((f) => `${path.basename(f.at.file)}:${f.at.line + 1} ${f.name}`), ['work.py:2 divide', 'app.py:11 <lambda>'])
})

py('a file that does not compile, and exits that are not errors', { 'bad.py': 'x = 1\ndef f(:\n', 'main.py': 'import bad\n', 'quit.py': "import sys\nprint('bye')\nsys.exit('done')\n" }, async (ws) => {
  await ws.run(python, ['main.py'])
  assert.match(ws.lines()[0], /^bad\.py:2 error SyntaxError: /)
  ws.store.clear()
  await ws.run(python, ['quit.py'])
  assert.deepEqual(ws.lines(), ['quit.py:2 log bye'])
})

py('requests of urllib', {}, async (ws, t) => {
  const server = http.createServer((req, res) => {
    res.statusCode = req.url === '/missing' ? 404 : req.url === '/old' ? 302 : 200
    if (req.url === '/old') res.setHeader('location', '/new')
    res.end('{"a": 1}')
  }).listen(0)
  await new Promise((r) => server.once('listening', r))
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address().port}`
  fs.writeFileSync(path.join(ws.root, 'net.py'), `from urllib.request import urlopen
def get(path):
    return urlopen('${base}' + path)
print(get('/old').read())
try:
    get('/missing')
except Exception:
    pass
`)
  await ws.run(python, ['net.py'])
  const lines = ws.lines().map((l) => l.replace(/ \d+ ms/, ' N ms').replace(base, ''))
  assert.deepEqual(lines, ['net.py:3 network GET /old → 200 · N ms', `net.py:4 log b'{"a": 1}'`, 'net.py:3 error GET /missing → 404 Not Found · N ms'])
  assert.deepEqual(ws.store.logs[2].callers.map((c) => c.line + 1), [6])
})

py('processes: forks, pools and a second run', {
  'pool.py': `import multiprocessing as mp, os, warnings, sys
warnings.simplefilter('error')
def work(n):
    print('work', n)
    return n
if __name__ == '__main__':
    print('start')
    for kind in ['spawn'] + (['fork'] if 'fork' in mp.get_all_start_methods() else []):
        with mp.get_context(kind).Pool(2) as pool:
            pool.map(work, range(3))
            pool.close()
            pool.join()
    if hasattr(os, 'fork'):
        pid = os.fork()
        if pid == 0:
            print('child')
            sys.exit()
        os.waitpid(pid, 0)
    print('end')
`,
}, async (ws) => {
  for (let run = 0; run < 2; run++) {
    const { output, code } = await ws.run(python, ['pool.py'])
    assert.equal(code, 0, output)
    assert.ok(!/Warning/.test(output), output)
    const all = ws.lines()
    const fork = process.platform !== 'win32'
    assert.equal(all.filter((l) => l.includes('work')).length, fork ? 6 : 3, all.join('\n'))
    assert.equal(all.filter((l) => l.includes('child')).length, fork ? 1 : 0)
    assert.equal(all.filter((l) => /start|end/.test(l)).length, 2)
  }
})

py('the program finds everything as it was', {
  'other/x.py': 'pass\n',
  'site/sitecustomize.py': "import builtins\nbuiltins.CUSTOM = 'theirs'\n",
  'site/helper.py': 'pass\n',
  'sub/look.py': `import os, sys, inspect, pickle, builtins
here = os.path.dirname(os.path.abspath(__file__))
print(sys.path[0] == here, os.getcwd() in sys.path, any('.kunai' in p for p in sys.path))
print(sys.version_info < (3, 10) or inspect.signature(print) is not None, print.__name__, pickle.loads(pickle.dumps(print)) is print)
print(getattr(builtins, 'CUSTOM', None), 'logging' in sys.modules, 'socket' in sys.modules, 'threading' in sys.modules)
`,
}, async (ws) => {
  assert.equal((await ws.run(python, ['sub/look.py'])).output, 'True False False\nTrue print True\nNone False False False\n')
  ws.env.PYTHONPATH = path.join(ws.root, 'site') + ws.env.PYTHONPATH
  assert.match((await ws.run(python, ['sub/look.py'])).output, /theirs/)
  ws.env.PYTHONPATH = ws.env.PYTHONPATH.split(path.delimiter).reverse().join(path.delimiter)
  ws.store.clear()
  assert.match((await ws.run(python, ['sub/look.py'])).output, /theirs/)
  assert.equal(ws.lines().length, 3)
  // Outside of what the editor has open, nothing happens.
  assert.equal(execFileSync(python, ['-c', 'print(print)'], { cwd: '/', env: ws.env, encoding: 'utf8' }).trim(), '<built-in function print>')
})

py('a program that stays, and many prints', { 'loop.py': "import time\nfor i in range(20000): print(i)\nprint('last')\ntime.sleep(60)\n" }, async (ws) => {
  ws.start(python, ['loop.py'])
  await until(() => ws.lines().at(-1) === 'loop.py:3 log last')
  assert.ok(ws.store.logs.length <= 1000)
  await sleep(50)
})
