"""Logpoints, coverage and predictive logging: watches lines run, and reads what they left in the variables.

The program's code is not changed. python tells when a line starts (sys.monitoring, or sys.settrace before 3.12), and the
source tells what each line does.
"""
import ast
import os
import re
import sys
import time

import kunai_hook as hook

MONITOR = getattr(sys, "monitoring", None)
KEPT = 5
HINT_NODES = 400
HINT_TIME = 0.015
MAX_STATES = 20000
LOGGERS = {"debug", "info", "warning", "warn", "error", "exception", "critical", "log", "print", "success", "trace"}
PRINTERS = {"print", "pprint", "pp", "ic", "rprint", "echo"}
SIMPLE = (int, float, str, bool, bytes, complex, type(None))
MISSING = object()

_clock = time.perf_counter
_text = hook._text


# --- What the source says ---------------------------------------------------------------------------------------------

class Statement:
    __slots__ = ("id", "first", "last", "kind", "label", "paths", "body", "logs", "runs")

    def __init__(self, id, first, last, kind, label="", paths=(), body=None, logs=False):
        self.id, self.first, self.last, self.kind, self.label = id, first, last, kind, label
        self.paths, self.body, self.logs = paths, body, logs
        self.runs = True


class Scope:
    def __init__(self, name, first, line, last, args, parent):
        self.name, self.first, self.line, self.last = name, first, line, last
        self.args, self.parent = args, parent
        self.statements = []
        self.lines = {}


def _path(node):
    """How to read again what was assigned: ("self", ".name") or ("rows", 0). None if that could do something."""
    if isinstance(node, ast.Name):
        return (node.id,)
    if isinstance(node, ast.Attribute):
        base = _path(node.value)
        return base and base + ("." + node.attr,)
    if isinstance(node, ast.Subscript):
        index = node.slice
        if type(index).__name__ == "Index":
            index = index.value
        base = _path(node.value)
        if base and isinstance(index, ast.Constant):
            return base + ((index.value,),)
        if base and isinstance(index, ast.Name):
            return base + ((_Name(index.id),),)
        return base
    return None


class _Name(str):
    pass


def _shown(path):
    out = path[0]
    for part in path[1:]:
        out += part if isinstance(part, str) else "[%s]" % (part[0] if isinstance(part[0], _Name) else repr(part[0]))
    return out


def _targets(node):
    if isinstance(node, (ast.Tuple, ast.List)):
        return [p for e in node.elts for p in _targets(e)]
    if isinstance(node, ast.Starred):
        return _targets(node.value)
    path = _path(node)
    return [path] if path else []


def _used(node):
    """The variables of an expression, without the functions that it calls."""
    called = {id(n.func) for n in ast.walk(node) if isinstance(n, ast.Call)}
    inner = {a.arg for n in ast.walk(node) if isinstance(n, ast.Lambda) for a in n.args.args}
    inner |= {n.id for n in ast.walk(node) if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store)}
    names = []
    for n in ast.walk(node):
        if isinstance(n, ast.Name) and id(n) not in called and n.id not in inner and n.id not in names:
            names.append(n.id)
    return [(n,) for n in names]


def _logs(node):
    for n in ast.walk(node):
        if isinstance(n, ast.Call):
            f = n.func
            if isinstance(f, ast.Name) and f.id in PRINTERS:
                return True
            if isinstance(f, ast.Attribute) and f.attr in LOGGERS and re.search(r"log|console", _shown(_path(f.value) or ("",)), re.I):
                return True
    return False


class Source:
    """The statements of a file, by function."""

    def __init__(self, path):
        with open(path, "rb") as file:
            data = file.read()
        tree = ast.parse(data, path)
        self.path = path
        self.text = data.decode("utf-8", "replace")
        self.statements = []
        self.scopes = {}
        self.codes = {}
        self.all_scopes = []
        self.time = os.stat(path).st_mtime
        module = self.scope("<module>", 0, 0, len(self.text.splitlines()) + 1, [], None)
        self.block(tree.body, module)
        runs = set()
        self.executable(compile(tree, path, "exec", dont_inherit=True), runs)
        for s in self.statements:
            s.runs = any(line in runs for line in range(s.first, s.last + 1))

    def same(self, code):
        """Whether a function that runs is the one in the file. It may have been saved after it was loaded."""
        mine = self.codes.get((code.co_name, code.co_firstlineno))
        table = "co_linetable" if hasattr(code, "co_linetable") else "co_lnotab"
        return mine is not None and getattr(mine, table) == getattr(code, table)

    def executable(self, code, runs):
        self.codes.setdefault((code.co_name, code.co_firstlineno), code)
        if hasattr(code, "co_lines"):
            runs.update(line for _, _, line in code.co_lines() if line)
        else:
            import dis

            runs.update(line for _, line in dis.findlinestarts(code))
        for const in code.co_consts:
            if hasattr(const, "co_code"):
                self.executable(const, runs)

    def scope(self, name, first, line, last, args, parent):
        scope = Scope(name, first, line, last, args, parent)
        self.scopes.setdefault((name, first), scope)
        self.all_scopes.append(scope)
        return scope

    def of(self, code):
        if code.co_name == "<module>":
            return self.scopes[("<module>", 0)]
        return self.scopes.get((code.co_name, code.co_firstlineno))

    def short(self, node):
        text = re.sub(r"\s+", " ", ast.get_source_segment(self.text, node) or "…")
        return text if len(text) <= 60 else text[:60] + "…"

    def add(self, scope, first, last, kind, label="", paths=(), body=None, node=None):
        s = Statement(len(self.statements), first, last, kind, label, paths, body, node is not None and _logs(node))
        self.statements.append(s)
        scope.statements.append(s)
        for line in range(first, last + 1):
            scope.lines.setdefault(line, []).append(s)

    def lambdas(self, node, scope):
        for n in ast.walk(node):
            if isinstance(n, ast.Lambda):
                self.scope("<lambda>", n.lineno, n.lineno, n.end_lineno, _arguments(n.args), scope)

    def block(self, nodes, scope):
        for node in nodes:
            self.statement(node, scope)

    def statement(self, node, scope):
        kind = type(node).__name__
        first, last = node.lineno, node.end_lineno
        if kind in ("FunctionDef", "AsyncFunctionDef", "ClassDef"):
            above = min([d.lineno for d in node.decorator_list] + [first])
            self.add(scope, above, first, "plain")
            args = [] if kind == "ClassDef" else _arguments(node.args)
            self.block(node.body, self.scope(node.name, above, first, last, args, scope))
            return
        if kind in ("Global", "Nonlocal"):
            return
        if kind == "Expr" and isinstance(node.value, ast.Constant):
            return
        if kind in ("Try", "TryStar"):
            self.block(node.body, scope)
            for handler in node.handlers:
                body = (handler.body[0].lineno, handler.body[-1].end_lineno)
                self.add(scope, handler.lineno, handler.lineno, "body" if body[0] > handler.lineno else "plain", "", [(handler.name,)] if handler.name else [], body)
                self.block(handler.body, scope)
            self.block(node.orelse, scope)
            self.block(node.finalbody, scope)
            return
        if kind == "Match":
            self.lambdas(node.subject, scope)
            self.add(scope, first, node.subject.end_lineno, "names", "", _used(node.subject))
            for case in node.cases:
                self.block(case.body, scope)
            return
        if hasattr(node, "body") and isinstance(node.body, list):
            if kind in ("If", "While"):
                head, paths, how = node.test, _used(node.test), "test"
                label = "%s %s →" % (kind.lower(), self.short(head))
                end = head.end_lineno
            elif kind in ("For", "AsyncFor"):
                head, paths, how, label = node.iter, _targets(node.target), "body", ""
                end = head.end_lineno
            else:
                head, how, label = node, "body", ""
                paths = [p for item in node.items if item.optional_vars for p in _targets(item.optional_vars)]
                end = max((item.optional_vars or item.context_expr).end_lineno for item in node.items)
                for item in node.items:
                    self.lambdas(item.context_expr, scope)
            if how != "body" or head is not node:
                self.lambdas(head, scope)
            body = (min(getattr(b, "lineno", first) for b in node.body), node.body[-1].end_lineno)
            if body[0] <= end:
                # if x: return 1
                how, label = "names", ""
            self.add(scope, first, end, how, label, paths, body, head if head is not node else None)
            if how != "names" or body[0] > end:
                self.block(node.body, scope)
            self.block(getattr(node, "orelse", None) or [], scope)
            return
        self.lambdas(node, scope)
        if kind == "Assign":
            self.add(scope, first, last, "assign", "", [p for t in node.targets for p in _targets(t)], None, node)
        elif kind in ("AugAssign", "AnnAssign"):
            if kind == "AugAssign" or node.value is not None:
                self.add(scope, first, last, "assign", "", _targets(node.target), None, node)
        elif kind == "Return":
            self.add(scope, first, last, "return", "returns", (), None, node)
        elif kind in ("Expr", "Assert"):
            self.add(scope, first, last, "names", "", _used(node), None, node)
        else:
            self.add(scope, first, last, "plain", "", (), None, node)


def _arguments(args):
    names = [a.arg for a in getattr(args, "posonlyargs", []) + args.args]
    if args.vararg:
        names.append(args.vararg.arg)
    names += [a.arg for a in args.kwonlyargs]
    if args.kwarg:
        names.append(args.kwarg.arg)
    return names


# --- Reading values ---------------------------------------------------------------------------------------------------

def _read(path, local, world):
    """The value of a variable or of a field, without running anything."""
    value = local.get(path[0], MISSING)
    if value is MISSING:
        value = world.get(path[0], MISSING)
    for part in path[1:]:
        if value is MISSING:
            return MISSING
        if isinstance(part, str):
            name = part[1:]
            try:
                fields = object.__getattribute__(value, "__dict__")
            except AttributeError:
                fields = {}
            if name in fields:
                value = fields[name]
                continue
            found = next((k.__dict__[name] for k in type(value).__mro__ if name in k.__dict__), MISSING)
            # A slot is a field too. A property is a function.
            value = object.__getattribute__(value, name) if type(found).__name__ == "member_descriptor" else MISSING
        else:
            index = part[0]
            if isinstance(index, _Name):
                index = _read((str(index),), local, world)
            try:
                value = value[index] if type(value) in (dict, list, tuple) else MISSING
            except (KeyError, IndexError, TypeError):
                value = MISSING
    return value


def _boring(value):
    return type(value).__name__ in ("module", "function", "builtin_function_or_method", "type", "method") or isinstance(value, type)


def _describe(label, pairs, single=None, nodes=None):
    copy = hook.Copy()
    if nodes:
        copy.budget = nodes
    if single is not None:
        return [_text(label), copy.of(single[0])]
    if len(pairs) == 1 and not label:
        return [_text(pairs[0][0] + " ="), copy.of(pairs[0][1])]
    shown = {"t": "object", "c": "Object", "p": [[k, copy.of(v)] for k, v in pairs]}
    return ([_text(label)] if label else []) + ([shown] if pairs else [])


def _duration(ms):
    if ms < 10:
        return "%.2f ms" % ms
    if ms < 1000:
        return "%d ms" % round(ms)
    if ms < 60000:
        return "%.2f s" % (ms / 1000)
    return "%d min %d s" % (ms // 60000, round(ms % 60000 / 1000))


def _message(text):
    """Text and {expressions}, which may have braces of their own."""
    parts, plain, i = [], "", 0
    while i < len(text):
        if text[i] == "{":
            depth, end = 1, i + 1
            while end < len(text) and depth:
                depth += {"{": 1, "}": -1}.get(text[end], 0)
                end += 1
            if not depth and text[i + 1 : end - 1].strip():
                parts.append((plain, None))
                parts.append((None, text[i + 1 : end - 1].strip()))
                plain, i = "", end
                continue
        plain += text[i]
        i += 1
    parts.append((plain, None))
    return [(t, c) for t, c in parts if c or t.strip()]


# --- Watching ---------------------------------------------------------------------------------------------------------

class Point:
    def __init__(self, line, message, condition):
        self.line, self.condition = line, condition
        self.special = message.strip() if message and message.strip() in ("$time", "$trace") else None
        self.message = None if self.special or not message else [(t, c and self.code(c)) for t, c in _message(message)]
        self.test = self.code(condition) if condition else None

    @staticmethod
    def code(text):
        try:
            return compile(text, "<logpoint>", "eval")
        except SyntaxError as error:
            return error


class State:
    __slots__ = ("pending", "at", "result", "held", "dead")

    def __init__(self):
        self.pending = None
        self.at = -1
        self.result = None
        # Statements whose condition was true when they started.
        self.held = {}
        self.dead = False


class Watched:
    """What to do in one function."""

    __slots__ = ("source", "scope", "points", "before", "whole", "hints", "covers", "active")

    def __init__(self, source, scope):
        self.source, self.scope = source, scope
        # By statement: the lines of the editor to log it for.
        self.points = {}
        # By statement: messages, conditions and times, which come before it runs.
        self.before = {}
        self.whole = None
        self.hints = False
        self.covers = None
        self.active = False


class Kept:
    __slots__ = ("id", "file", "line", "count", "values", "fresh")

    def __init__(self, id, file, line):
        self.id, self.file, self.line = id, file, line
        self.count, self.values, self.fresh = 0, [], False


class Probes:
    def __init__(self):
        self.points = {}
        self.coverage = self.predict = False
        self.on = False
        self.tool = None
        self.sources = {}
        self.known = {}
        self.armed = {}
        self.states = {}
        self.ran = {}
        self.kept = {}
        self.fresh = []
        self.uncovered = False
        self.spent = 0.0
        self.mark = None
        self.tracing = False
        self.started = time.time()

    # What the editor asks for

    def apply(self, control):
        points = {}
        for name, some in (control.get("points") or {}).items():
            if name.lower().endswith((".py", ".pyw")):
                points[self.key(name)] = [Point(p["line"], p.get("message"), p.get("condition")) for p in some]
        self.points = points
        self.coverage = bool(control.get("coverage"))
        self.predict = bool(control.get("predict"))
        self.on = bool(points or self.coverage or self.predict) and not self.debugged()
        for kept in self.kept.values():
            kept.count = 0
            self.wait(kept)
        self.kept = {}
        self.known = {}
        self.sources = {p: s for p, s in self.sources.items() if p in self.ran}
        if not self.predict:
            self.fresh = [k for k in self.fresh if not k.count]
        if MONITOR:
            self.monitor()

    @staticmethod
    def key(path):
        return os.path.normcase(os.path.realpath(path))

    @staticmethod
    def debugged():
        # Its breakpoints are for stopping.
        return "pydevd" in sys.modules or "debugpy" in sys.modules or "bdb" in sys.modules and sys.gettrace() is not None

    def source(self, path):
        try:
            return self.sources[path]
        except KeyError:
            pass
        try:
            source = Source(path)
        except Exception:
            source = None
        self.sources[path] = source
        return source

    def watched(self, code):
        """How to watch a function, or None."""
        key = id(code)
        found = self.known.get(key)
        if found is not None and found[0] is code:
            return found[1]
        watched = None
        path = hook._user_file(code.co_filename)
        if path and self.on:
            if self.debugged():
                self.on = False
            else:
                watched = self.plan(path, code)
        self.known[key] = (code, watched)
        return watched

    def plan(self, path, code):
        points = self.points.get(self.key(path), ())
        if not (points or self.coverage or self.predict):
            return None
        source = self.source(path)
        scope = source and source.of(code)
        if scope is None or source.time > self.started and not source.same(code):
            return None
        w = Watched(source, scope)
        for point in points:
            plain = not (point.special or point.message or point.test)
            inside = [s for s in source.all_scopes if s.line == point.line and s.name not in ("<module>", "<lambda>")]
            if inside and plain:
                outer = inside[0]
                if outer.line <= scope.line <= outer.last and scope.name != "<lambda>":
                    w.whole = (scope.line, point.line)
                    for s in scope.statements:
                        if s.kind != "plain" and not s.logs:
                            w.points.setdefault(s.id, (s.first, point.line))
                continue
            if inside:
                # A message on the first line of a function is for each call, and not for when it is defined.
                if inside[0] is scope:
                    w.before.setdefault(-1, []).append(point)
                continue
            if scope.name == "<lambda>":
                if plain and scope.first <= point.line <= scope.last:
                    w.whole = (point.line, point.line)
                continue
            for s in scope.lines.get(point.line, ()):
                if plain:
                    w.points[s.id] = (point.line, point.line)
                else:
                    w.before.setdefault(s.id, []).append(point)
        if self.predict and scope.name != "<lambda>":
            w.hints = scope in self.near(source, points)
        if self.coverage:
            if scope.name == "<module>" and path not in self.ran:
                self.ran[path] = set()
                self.uncovered = True
            w.covers = self.ran.get(path)
        w.active = bool(w.points or w.before or w.whole or w.hints)
        return w if w.active or w.covers is not None else None

    def near(self, source, points):
        """The functions that log something, and the ones around them."""
        found = set()
        for scope in source.all_scopes:
            if any(s.logs for s in scope.statements) or any(p.line in scope.lines or p.line == scope.line for p in points):
                while scope is not None:
                    found.add(scope)
                    scope = scope.parent
        return found

    # What python tells

    def started_function(self, frame, w):
        if len(self.states) > MAX_STATES:
            self.states.clear()
        self.states[id(frame)] = State()
        if not w.active:
            return
        for point in w.before.get(-1, ()):
            if self.special(point, frame, w):
                local = frame.f_locals
                self.log(w, (point.line, point.line), _describe(w.scope.name + "()", [(n, local[n]) for n in w.scope.args if n in local]))
        if w.whole and w.scope.name != "<module>" or w.hints:
            local = frame.f_locals
            pairs = [(n, local[n]) for n in w.scope.args if n in local]
            if w.whole and w.scope.name != "<lambda>" and w.scope.args is not None and frame.f_code.co_flags & 2:
                self.log(w, w.whole, _describe(w.scope.name + "()", pairs))
            elif w.hints and pairs:
                self.keep(w, "f%d" % w.scope.line, w.scope.line, w.scope.name + "()", pairs)

    def line(self, frame, w, line):
        state = self.states.get(id(frame))
        if state is None:
            state = self.states[id(frame)] = State()
        now = w.scope.lines.get(line)
        pending = state.pending
        at = frame.f_lasti
        if pending is not None:
            if now is pending or now is not None and now[0] is pending[0]:
                if at > state.at:
                    return
            if w.active:
                self.finish(frame, w, state, line)
        state.pending, state.at, state.dead = now, at, False
        state.held = {}
        if now is None:
            return
        if w.covers is not None:
            for s in now:
                if s.id not in w.covers:
                    w.covers.add(s.id)
                    self.uncovered = True
        if w.before:
            for s in now:
                for point in w.before.get(s.id, ()):
                    if self.special(point, frame, w):
                        state.held[s.id] = (point.line, point.line)

    def finish(self, frame, w, state, line):
        """The pending statement is done: line starts, or None at the end of the function."""
        for s in state.pending:
            place = w.points.get(s.id) or state.held.get(s.id)
            if place is None and not w.hints:
                continue
            if s.kind == "return":
                # Not yet: a "finally" may come first.
                state.result = (s, place)
                continue
            inside = s.body is not None and line is not None and s.body[0] <= line <= s.body[1]
            if s.kind == "test":
                if place:
                    self.log(w, place, _describe(s.label, (), (inside,)))
                else:
                    self.keep(w, s.id, s.first, s.label, None, inside)
                continue
            if s.kind == "body" and not inside:
                continue
            if not place and (s.kind in ("names", "plain") or s.logs):
                continue
            local, world = frame.f_locals, frame.f_globals
            pairs = []
            for path in s.paths:
                value = _read(path, local, world)
                if value is not MISSING and not (s.kind == "names" and _boring(value)):
                    pairs.append((_shown(path), value))
            if place:
                self.log(w, place, _describe("" if pairs else "reached", pairs))
            elif pairs:
                self.keep(w, s.id, s.first, "", pairs)

    def returned(self, frame, w, value):
        state = self.states.pop(id(frame), None)
        if state is None or not w.active:
            return
        if w.scope.name == "<lambda>":
            if w.whole:
                local = frame.f_locals
                pairs = [(n, local[n]) for n in w.scope.args if n in local]
                shown = _describe("lambda", pairs)
                self.log(w, w.whole, shown + [_text("→"), hook.Copy().of(value)])
            return
        if state.pending:
            self.finish(frame, w, state, None)
        if state.result is not None:
            s, place = state.result
            if place:
                self.log(w, place, _describe(s.label, (), (value,)))
            elif w.hints and not s.logs:
                self.keep(w, s.id, s.first, s.label, None, value)

    def raised(self, frame):
        state = self.states.get(id(frame))
        if state is not None:
            state.pending = None
            state.result = None
            state.dead = True

    # What the editor gets

    def log(self, w, place, args):
        line, point = place
        hook.sender.push("log", "logpoint", args, "", {"file": w.source.path, "line": line, "point": point})

    def special(self, point, frame, w):
        """True if the value of the line is still to come: a condition without a message."""
        place = (point.line, point.line)
        world, local = frame.f_globals, dict(frame.f_locals)

        def run(code):
            if isinstance(code, SyntaxError):
                raise code
            return eval(code, world, local)

        try:
            if point.test is not None and not run(point.test):
                return False
            if point.special == "$trace":
                name = frame.f_code.co_name
                hook.sender.push("log", "trace", [_text(name + "()" if name[0] != "<" else "Trace")], hook._stack(frame), {"file": w.source.path, "line": point.line, "point": point.line})
                return False
            if point.special == "$time":
                now, before = _clock(), self.mark
                here = "%s:%d" % (os.path.basename(w.source.path), point.line)
                self.log(w, place, [_text("⏱ %s since %s" % (_duration((now - before[0]) * 1000), before[1]) if before else "⏱ start")])
                self.mark = (_clock(), here)
                return False
            if point.message is None:
                return True
            copy = hook.Copy()
            self.log(w, place, [_text(t.strip()) if t is not None else copy.of(run(c)) for t, c in point.message])
        except Exception as error:
            self.log(w, place, [_text("Logpoint failed: %s: %s" % (type(error).__name__, error))])
        return False

    def keep(self, w, key, line, label, pairs, single=MISSING):
        name = "%s:%s" % (w.source.path, key)
        kept = self.kept.get(name)
        if kept is None:
            kept = self.kept[name] = Kept(name, w.source.path, line)
        kept.count += 1
        if not kept.fresh:
            self.wait(kept)
        simple = isinstance(single, SIMPLE) if pairs is None else all(isinstance(v, SIMPLE) for _, v in pairs)
        one = None if pairs is not None else (single,)
        if simple:
            value = (kept.count, None, (label, pairs or (), one))
        else:
            if kept.values and self.spent > HINT_TIME:
                return
            start = _clock()
            value = (kept.count, _describe(label, pairs or (), one, HINT_NODES), None)
            self.spent += _clock() - start
        kept.values.append(value)
        if len(kept.values) > KEPT:
            del kept.values[0]

    def wait(self, kept):
        kept.fresh = True
        self.fresh.append(kept)

    def take(self):
        """The coverage and the values that are new since the last time."""
        out = {}
        if self.uncovered:
            self.uncovered = False
            files = []
            for path, ran in list(self.ran.items()):
                source = self.sources.get(path)
                lines = {}
                for s in source.statements if source else ():
                    if s.runs:
                        both = lines.setdefault(s.first, [0, 0])
                        both[0] += s.id in ran
                        both[1] += 1
                files.append({"file": path, "lines": [[line, a, b] for line, (a, b) in lines.items()]})
            out["coverage"] = files
        if self.fresh:
            fresh, self.fresh = self.fresh, []
            self.spent = 0.0
            out["hints"] = hints = []
            for kept in fresh:
                kept.fresh = False
                values = [[run, args or _describe(raw[0], raw[1], raw[2], HINT_NODES)] for run, args, raw in list(kept.values)] if kept.count else []
                hints.append({"id": kept.id, "file": kept.file, "line": kept.line, "count": kept.count, "values": values})
        return out

    # Since python 3.12

    def monitor(self):
        events = MONITOR.events
        if self.tool is None:
            if not self.on:
                return
            # 0 to 2 and 5 are for debuggers, coverage and profilers.
            for tool in (4, 3):
                if MONITOR.get_tool(tool) is None:
                    MONITOR.use_tool_id(tool, "kunai")
                    self.tool = tool
                    break
            else:
                self.on = False
                return
            off = MONITOR.DISABLE

            def quiet(watch):
                def run(*args):
                    me = hook._ident()
                    if me in hook._busy:
                        return None
                    hook._busy.add(me)
                    try:
                        return watch(*args)
                    except Exception:
                        if os.environ.get("KUNAI_DEBUG"):
                            raise
                    finally:
                        hook._busy.discard(me)

                return run

            def start(code, _):
                w = self.arm(code)
                if w is None:
                    return off
                self.started_function(sys._getframe(2), w)
                return None if w.active else off

            def resume(code, _):
                self.arm(code)
                return off

            def line(code, number):
                w = self.watched(code)
                if w is None:
                    return off
                if not w.active:
                    # Coverage alone needs each line once.
                    for s in w.scope.lines.get(number, ()):
                        if s.id not in w.covers:
                            w.covers.add(s.id)
                            self.uncovered = True
                    return off
                self.line(sys._getframe(2), w, number)

            def done(code, _, value):
                w = self.watched(code)
                if w is None:
                    return off
                self.returned(sys._getframe(2), w, value)

            def fail(code, _, error):
                if id(code) in self.armed:
                    self.raised(sys._getframe(2))

            for event, watch in ((events.PY_START, start), (events.PY_RESUME, resume), (events.LINE, line), (events.PY_RETURN, done), (events.RAISE, fail)):
                MONITOR.register_callback(self.tool, event, quiet(watch))
        armed, self.armed = self.armed, {}
        for code in armed.values():
            MONITOR.set_local_events(self.tool, code, 0)
        if not self.on:
            MONITOR.set_events(self.tool, 0)
            return
        MONITOR.set_events(self.tool, events.PY_START | events.PY_RESUME | events.RAISE)
        MONITOR.restart_events()
        # A function that runs now, such as the main loop, may never start again.
        for frame in list(sys._current_frames().values()):
            while frame is not None:
                self.arm(frame.f_code)
                frame = frame.f_back

    def arm(self, code):
        w = self.watched(code)
        if w is not None and id(code) not in self.armed:
            self.armed[id(code)] = code
            events = MONITOR.events
            MONITOR.set_local_events(self.tool, code, events.LINE | (events.PY_RETURN if w.active else 0))
        return w

    # Before

    def trace(self):
        """Only for the threads that start from now on, and this one."""
        if self.tracing or not self.on or sys.gettrace() is not None:
            return
        self.tracing = True
        started = hook._quietly(self.started_function)
        ran = hook._quietly(self.line)
        done = hook._quietly(self.returned)
        failed = hook._quietly(self.raised)

        def inside(frame, event, arg):
            w = self.watched(frame.f_code)
            if w is None:
                return inside
            if not w.active and w.covers.issuperset(s.id for s in w.scope.statements):
                return None
            if event == "line":
                ran(frame, w, frame.f_lineno)
            elif event == "exception":
                failed(frame)
            elif event == "return":
                state = self.states.get(id(frame))
                # A generator that stops for a while returns too, and so does a function that fails.
                if state is not None and not state.dead and not _paused(frame):
                    done(frame, w, arg)
            return inside

        def outside(frame, event, arg):
            if not self.on:
                return None
            w = self.watched(frame.f_code)
            if w is None or not w.active and w.covers.issuperset(s.id for s in w.scope.statements):
                return None
            if id(frame) not in self.states or frame.f_lasti < 0:
                started(frame, w)
            return inside

        self.outside = outside
        sys.settrace(outside)
        threads = sys.modules.get("threading")
        if threads is not None:
            threads.settrace(outside)


def _paused(frame):
    code = frame.f_code
    if not code.co_flags & 0x2A0:
        return False
    import opcode

    at = code.co_code[frame.f_lasti] if frame.f_lasti >= 0 else 0
    return opcode.opname[at] in ("YIELD_VALUE", "YIELD_FROM", "SEND")


probes = Probes()
