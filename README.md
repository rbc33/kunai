# Kunai

`console.log` values, runtime errors and network requests, next to the line that produced them. Free and open source, for VS Code, RSCode and other editors that run VS Code extensions.

![Inline values in the editor and the log panel](media/screenshot.png)

## Use it

1. Install the extension and open your project.
2. Open a **new** terminal in the editor and run your app as usual: `npm run dev`, `node server.js`, `npx vitest`…

There is nothing to configure, and nothing in your project or its `node_modules` is changed.

- **External terminal (Ghostty, iTerm…)**: run *Kunai: Copy Setup Line for External Terminals* and paste the line, or add it to `~/.zshrc`. It only acts inside folders that you have opened with Kunai.
- **Code Runner**: its programs are only seen in a terminal. Kunai offers to turn on `code-runner.runInTerminal`.
- **PHP, WordPress, Python or static servers**: run *Kunai: Copy \<script> Tag* and put it first in `<head>`, on your machine only.

## What it shows

- `console.log`, `info`, `debug`, `warn`, `error`, `table`, `dir`, `trace`, `assert`, `count`, `time` and `group`, with `%s`-style formats
- Uncaught errors and rejected promises, on the line that threw
- `fetch` and `XMLHttpRequest`: status, time, and the bodies sent and received
- The full value, and the previous ones, when you hover over it
- Objects as an interactive graph (*Graph* in the hover or the panel): zoom, collapse, search, and see what changed from one value to the next
- A panel with every log as a tree, with filter, pause and copy

![An object as a graph, with the changed values marked](media/graph.png)

## Tested with

Node.js 22, Bun, tsx, Express, Vite, Next.js 16 (Turbopack and webpack: server components, route handlers and client), webpack with every common `devtool`, Vitest and Jest. Other servers based on Node's `http` module should work too.

## How it works

New terminals get a `NODE_OPTIONS=--require ~/.kunai/hook.cjs`. The hook wraps `console` in each Node program and adds a small script to the HTML pages that its HTTP servers send. The editor reads the stack of each log and follows source maps to your file.

Everything stays on your machine: the extension listens on `127.0.0.1` with a token, and has no telemetry.

## Limits

- Servers over HTTP/2 (such as Vite with `https`) do not get the script automatically: use the `<script>` tag.
- Requests of Node's `http` module, which axios uses on servers, are not shown. `fetch` is.
- Deno, Web Workers and service workers are not captured.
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
