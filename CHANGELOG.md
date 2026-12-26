# Changelog

## 0.6.0

- Logpoints and coverage in Next.js (Turbopack and webpack: pages, server components and route handlers) and in webpack pages with every common `devtool`.
- They stay on after a hot update.
- Fixed: with Turbopack, logs of a file that was just saved lost their line until the page or the server started again.

## 0.5.0

- Map: every line that logged, by file, with its last value and how it changed.
- Watch a line to keep its value on top of the Map.
- Compare two logged values side by side.
- Timepoints measure the time between two lines, and tracepoints show who called a line.
- Times can be shown since the previous log or since the first one.
- A logpoint no longer counts the turns of a callback inside its line.

## 0.4.0

- Logpoints: a breakpoint shows the value of its line, without pausing and without changing your code. On the first line of a function or a class it covers all of it. Messages with `{expressions}` and conditions work too.
- Coverage: marks the lines that have run, in the server and in the page.
- `get_coverage` for AI agents.
- React elements are shown as `<Button> {…props}`.

## 0.3.0

- MCP server: AI agents can read the logs, errors and requests of your app, and wait for new ones.
- Kunai no longer loads itself into coding agents and other compiled Bun programs started from the terminal.
- Fixed the tooltips of the panel in RSCode.

## 0.2.0

- Values as interactive graphs: zoom, collapse, search, step through older values, and follow new ones as they arrive.

## 0.1.1

- `console.trace` shows its callers.
- Network requests show the body that was sent.
- Offers to make Code Runner use the terminal, so Kunai can see its programs.

## 0.1.0

- First version.
