# Changelog

## 0.9.0

- Python: logpoints, with conditions and messages, timepoints and tracepoints. From Python 3.12 they come and go while the program runs, also in its main loop.
- Python: coverage and predictive logging.
- `get_nearby_values` and `get_coverage` for AI agents work with Python.

## 0.8.0

Kunai now includes Python (3.8 or newer). Open a new terminal and run your program as usual.

- `print`, `logging`, `pprint`, Rich, Loguru, icecream and `click.echo`, next to their lines.
- Uncaught errors, also in threads, FastAPI, Flask and Django, and tests that fail in pytest.
- Requests of `requests`, `httpx`, `aiohttp` and `urllib`, with their JSON.
- Dataclasses, Pydantic, attrs and SQLAlchemy objects by their fields, and pandas, Polars, NumPy and PyTorch by their size and first rows.
- Logpoints, coverage and predictive logging are still for JavaScript and TypeScript only.

## 0.7.1

- A request that your app repeats all the time, such as a status every second, has one row in Logs and Map. It no longer makes them redraw and flicker, or pushes out your other logs.
- Requests are also shown on the lines that asked for them, not only in the shared function that calls `fetch`.
- The Map has one row for each request of a shared function.
- *Ignore Requests to This URL*, in the menu of a request, and the setting `kunai.ignoreRequests`.

## 0.7.0

- Predictive logging: a ⚑ marks the lines around your logs whose values were also seen (arguments, variables, conditions and results). Hover over it to read them, without another `console.log`. Turn it on with *Kunai: Toggle Predictive Logging*.
- React hooks: a logpoint on `useEffect`, `useMemo`, `useCallback` and similar hooks tells which dependency made it run, and warns when an object or a function is new but has the same content.
- `get_nearby_values` for AI agents.
- Vue's elements are shown as `<button> {…props}`, and logging one no longer makes Vue warn.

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
