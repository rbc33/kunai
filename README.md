# Kunai

`console.log` and `print` values, runtime errors and network requests, next to the line that produced them. For JavaScript, TypeScript and Python. Free and open source, for VS Code, RSCode and other editors that run VS Code extensions.

![Inline values in the editor and the log panel](media/screenshot.png)

## Use it

1. Install the extension and open your project.
2. Open a **new** terminal in the editor and run your app as usual: `npm run dev`, `node server.js`, `python app.py`, `uvicorn main:app --reload`, `pytest`…

There is nothing to configure, and nothing in your project or its `node_modules` is changed.

- **External terminal (Ghostty, iTerm…)**: run *Kunai: Copy Setup Line for External Terminals* and paste the line, or add it to `~/.zshrc`. It only acts inside folders that you have opened with Kunai.
- **Code Runner**: its programs are only seen in a terminal. Kunai offers to turn on `code-runner.runInTerminal`.
- **Pages from PHP, WordPress, Django, Flask or static servers**: run *Kunai: Copy \<script> Tag* and put it first in `<head>`, on your machine only.

## What it shows

- `console.log`, `info`, `debug`, `warn`, `error`, `table`, `dir`, `trace`, `assert`, `count`, `time` and `group`, with `%s`-style formats
- Uncaught errors and rejected promises, on the line that threw
- `fetch` and `XMLHttpRequest`: status, time, and the bodies sent and received
- The full value, and the previous ones, when you hover over it
- Objects as an interactive graph (*Graph* in the hover or the panel): zoom, collapse, search, and see what changed from one value to the next
- A panel with every log as a tree, with filter, pause and copy

![An object as a graph, with the changed values marked](media/graph.png)

## Python

![Values, a request and an error in a Python file](media/python.png)

Works with Python 3.8 or newer, in scripts, FastAPI, Flask, Django, gunicorn, multiprocessing and pytest. Virtual environments need nothing installed.

- `print`, `logging`, `pprint`, Rich, Loguru, icecream and `click.echo`. What libraries print or log by themselves is left out.
- Uncaught errors, on the line that raised them: also in threads, in a request of a web server, and in a test that fails.
- `requests`, `httpx`, `aiohttp` and `urllib`: status, time and JSON bodies (without the received body in `aiohttp`, `urllib` and streams).
- Objects by their fields, without running properties. DataFrames and arrays by their size and first rows.

Logpoints, timepoints, coverage and predictive logging work too, as described below. From Python 3.12, logpoints and predictive logging start and stop while the program runs, and cost nothing where you do not use them. Before 3.12 the program has to start again, and it runs much slower with them. Coverage always starts with the next run.

![Logpoints in a port scanner that is running](media/python-logpoints.png)

The value of a line is what it leaves in the variables, so a call whose result is not kept (`items.append(x)`) shows the variables that it uses. Jupyter notebooks are not captured.

## Map, watches and comparing

![Timepoints in the editor, and the Map with a watched line](media/map.png)

- **Map**, next to the logs: every line that logged, by file, with its last value and how it changed (`14 → 23.5 → 29.5`). Open a line for its history.
- **Watch** (in the hover or the Map) keeps a line on top, also after you restart the editor.
- **Compare** opens two values side by side, one property per line. From the hover it compares with the value before. In the panel, pick another log, or select two where the editor allows it.
- *Kunai: Change How Times Are Shown*: the clock, or the time since the previous or the first log.

## Logpoints and coverage

![Logpoints in two functions, and the coverage in the margin](media/logpoints.png)

**Logpoints.** Put a breakpoint (F9, or `Cmd+Alt+L` / `Ctrl+Alt+L`) on a line and its value appears next to it, without pausing and without a `console.log`. On the first line of a function or a class, you see its arguments and every line inside. A breakpoint's log message (`user {user.name}`) and condition work as usual.

**Timepoints and tracepoints.** *Kunai: Toggle Timepoint* on two or more lines shows the time from one to the next. *Kunai: Toggle Tracepoint* shows who called the line. They are breakpoints with the log message `$time` or `$trace`.

**Coverage.** Run *Kunai: Toggle Coverage*. Green lines have run, red ones have not, and half-filled ones ran partly.

**React hooks.** Put a logpoint on `useEffect`, `useMemo`, `useCallback`, `useLayoutEffect` or a hook of yours such as `useDebouncedEffect`, on its first line or on the one with the dependencies. It tells what made it run: `↻ useMemo · count 2 → 3`. An object or a function that is made again in every render, the usual reason for an effect that runs too often, is shown as *a new object with the same content*.

**Predictive logging.** Run *Kunai: Toggle Predictive Logging*. In the functions where you log something, or have a logpoint, Kunai also keeps the arguments, variables, conditions and results of the other lines. A ⚑ marks them, and hovering over it shows the last values. *Log this line* turns one into a logpoint.

![Flags on the lines around a log, and why two hooks ran](media/predictive.png)

The first time, restart your program or reload the page. After that, logpoints come and go while it runs. A new message or condition needs the file to load again: save it, or reload.

They work in Node.js 22.15 or newer (older versions: CommonJS only), and in pages of Vite, Next.js, webpack and plain scripts, with JavaScript, TypeScript, React, Vue and Svelte. Bun is not supported, and Next.js middleware is untested. Kunai adds the probes in memory while your code loads, and only while you use one of these. Python code is not changed: Kunai uses `sys.monitoring`, or `sys.settrace` before 3.12. Programs under a debugger are left alone.

## AI agents (MCP)

Kunai has an MCP server, so an agent can see what your code really does: the logged values, the errors with their stack in your source files, and the requests. Run *Kunai: Connect an AI Agent (MCP)* and choose yours. For Claude Code it is:

```sh
claude mcp add --scope user kunai -- node ~/.kunai/mcp.cjs
```

| Tool | What it does |
| --- | --- |
| `get_logs` | Lists logs, errors and requests, by level, file, line or text |
| `get_value` | A complete value, or a part of it such as `items[0].price` |
| `wait_for_logs` | Waits for a log, to check a change right after making it |
| `get_nearby_values` | What predictive logging saw around the logs of a file |
| `get_coverage` | Which lines of a file ran, and which never did |
| `clear_logs` | Empties the list |

The project has to be open in the editor. What an agent reads is sent to its AI provider, so mind what your app logs.

## Tested with

Node.js 22, Bun, tsx, Express, Vite (React, Vue and Svelte), Next.js 16 (Turbopack and webpack: server components, route handlers and client), webpack with every common `devtool`, Vitest and Jest. Python 3.8 to 3.15 with the libraries above. Other servers based on Node's `http` module should work too.

## How it works

New terminals get a `NODE_OPTIONS=--require ~/.kunai/hook.cjs`. The hook wraps `console` in each Node program and adds a small script to the HTML pages that its HTTP servers send. The editor reads the stack of each log and follows source maps to your file.

For Python, `PYTHONPATH` gets `~/.kunai/python`. Its `sitecustomize` runs when Python starts, wraps `print` and the others, and then runs the one that your Python already had, if any.

Kunai sends nothing out of your machine: the extension listens on `127.0.0.1` with a token, and has no telemetry.

## Limits

- Servers over HTTP/2 (such as Vite with `https`) do not get the script automatically: use the `<script>` tag.
- Requests of Node's `http` module, which axios uses on servers, are not shown. `fetch` is.
- Predictive logging slows down code that runs many thousands of times per second. In such code, objects may be shown from an earlier run, and the hover says which one.
- React hooks were tested with React 19 in Vite and Next.js, not with React Compiler or React Native.
- While logpoints, coverage or predictive logging are on, the code that Node prints above an uncaught error includes Kunai's probes. The line is right.
- Deno, Web Workers and service workers are not captured.
- An error raised inside `print` or a request shows one more frame, of Kunai, in Python's traceback.
- Python programs started with `-I`, `-E` or `-S` are not captured.
- Getters are shown as `(getter)`, not run.

## Remove it

Uninstall the extension, delete `~/.kunai`, and remove the line from `~/.zshrc` if you added it.

## Develop

```sh
npm install
npm test
npm run package   # kunai.vsix
```

MIT license.
