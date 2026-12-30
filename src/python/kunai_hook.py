"""Shows print(), logging, errors and requests next to their lines in the editor.

Runs inside the user's programs: it must never raise, never change what they do, and import next to nothing.
"""
import _thread
import json
import os
import re
import sys
import time

# As they are now: gevent and others replace them later.
_spawn = _thread.start_new_thread
_ident = _thread.get_ident
_sleep = time.sleep
_clock = time.perf_counter
_dumps = json.dumps

HOME = os.path.join(os.environ.get("KUNAI_HOME") or os.path.expanduser("~"), ".kunai")
HERE = os.path.normcase(os.path.dirname(os.path.abspath(__file__)))
START_DIR = os.getcwd()

MAX_DEPTH, MAX_ITEMS, MAX_STRING, MAX_NODES = 6, 100, 10000, 3000
MAX_BODY = 2 * 1024 * 1024
MAX_FRAMES = 30
LIBRARY = re.compile(r"[\\/](site-packages|dist-packages|node_modules|\.kunai)[\\/]|^<")
JSON_TYPE = re.compile(r"\bjson\b", re.I)


# --- Where: the user's files ------------------------------------------------------------------------------------------

class State:
    server = None
    roots = ()
    stdlib = ()


_known_files = {}


def _user_file(name):
    """The full path of a file of the project, or None."""
    try:
        return _known_files[name]
    except KeyError:
        pass
    found = None
    if not LIBRARY.search(name):
        path = os.path.normpath(os.path.join(START_DIR, name))
        same = os.path.normcase(path)
        # A project may hold its own python, in .venv or in the folder of a version manager.
        if same.startswith(State.roots) and not same.startswith(State.stdlib):
            found = path
    if len(_known_files) < 5000:
        _known_files[name] = found
    return found


def _line(path, line, name):
    return '  File "%s", line %d, in %s' % (path, line or 1, name)


def _stack(frame):
    """The calls in the project, innermost first."""
    lines = []
    while frame is not None and len(lines) < MAX_FRAMES:
        code = frame.f_code
        path = _user_file(code.co_filename)
        if path:
            lines.append(_line(path, frame.f_lineno, code.co_name))
        frame = frame.f_back
    return "\n".join(lines)


def _error_stack(error):
    lines = []
    tb = error.__traceback__
    while tb is not None:
        code = tb.tb_frame.f_code
        path = _user_file(code.co_filename)
        if path:
            lines.append(_line(path, tb.tb_lineno, code.co_name))
        tb = tb.tb_next
    # A file that does not compile has no frame of its own.
    if isinstance(error, SyntaxError) and error.filename:
        path = _user_file(error.filename)
        if path:
            lines.append(_line(path, error.lineno, "<module>"))
    return "\n".join(reversed(lines[-MAX_FRAMES:]))


# --- What: a copy of the values ---------------------------------------------------------------------------------------

def _text(v):
    return {"t": "text", "v": v}


def _cut(s, most=300):
    return s if len(s) <= most else s[:most] + "…"


class Copy:
    def __init__(self):
        self.budget = MAX_NODES
        self.seen = []

    def of(self, value):
        try:
            return self.visit(value, 0)
        except Exception:
            return _text("(unreadable)")

    def string(self, v):
        v = str.__str__(v)
        if len(v) > MAX_STRING:
            return {"t": "string", "v": v[:MAX_STRING], "x": len(v) - MAX_STRING}
        return {"t": "string", "v": v}

    def items(self, values, total, depth):
        out = []
        for v in values:
            if len(out) >= MAX_ITEMS or self.budget <= 0:
                break
            out.append(self.visit(v, depth + 1))
        more = total - len(out)
        return (out, more) if more > 0 else (out, None)

    def listed(self, name, values, total, depth):
        p, more = self.items(values, total, depth)
        out = {"t": "array", "c": name, "n": total, "p": p}
        if more:
            out["x"] = more
        return out

    def props(self, name, pairs, depth):
        p = []
        more = 0
        for key, v in pairs:
            if len(p) >= MAX_ITEMS or self.budget <= 0:
                more += 1
                continue
            p.append([str(key), self.visit(v, depth + 1)])
        out = {"t": "object", "c": name, "p": p}
        if more:
            out["x"] = more
        return out

    def visit(self, v, depth):
        self.budget -= 1
        kind = type(v)
        if v is None or v is True or v is False or v is Ellipsis or v is NotImplemented:
            return {"t": "prim", "v": str(v)}
        if isinstance(v, str) and not _is_enum(v):
            return self.string(v)
        if kind is int or kind is float or kind is complex:
            try:
                return {"t": "prim", "v": repr(v)}
            except ValueError:
                return _text("int (%d bits)" % v.bit_length())
        if isinstance(v, (bytes, bytearray)):
            return {"t": "prim", "v": repr(v) if len(v) <= 200 else "%s… (%d bytes)" % (repr(v[:200]), len(v))}
        if any(v is s for s in self.seen):
            return _text("[Circular]")
        if isinstance(v, type):
            return {"t": "fn", "v": "class " + v.__name__}
        if _is_enum(v):
            return {"t": "prim", "v": "%s.%s" % (kind.__name__, v.name)}
        if callable(v) and hasattr(v, "__code__") or kind.__name__ in ("builtin_function_or_method", "method"):
            return {"t": "fn", "v": "def " + getattr(v, "__name__", "?")}
        if depth >= MAX_DEPTH or self.budget <= 0:
            return _text(kind.__name__ + ("(%d)" % len(v) if isinstance(v, (list, tuple, dict, set, frozenset)) else " {…}"))
        self.seen.append(v)
        try:
            return self.container(v, kind, depth)
        finally:
            self.seen.pop()

    def container(self, v, kind, depth):
        name = kind.__name__
        if isinstance(v, dict):
            # The methods of dict: a subclass may do something else.
            pairs = list(dict.items(v))
            if all(isinstance(k, str) for k, _ in pairs[:MAX_ITEMS]):
                return self.props("dict" if kind is dict else name, pairs, depth)
            p = [[self.visit(k, depth + 1), self.visit(x, depth + 1)] for k, x in pairs[:MAX_ITEMS]]
            out = {"t": "map", "c": name, "n": len(pairs), "p": p}
            if len(pairs) > len(p):
                out["x"] = len(pairs) - len(p)
            return out
        if isinstance(v, tuple) and hasattr(kind, "_fields"):
            return self.props(name, zip(kind._fields, v), depth)
        if isinstance(v, (list, tuple, set, frozenset)):
            return self.listed(name, list(v), len(v), depth)
        if isinstance(v, BaseException):
            return self.error(v, depth)
        root = (kind.__module__ or "").split(".")[0]
        if root in ("numpy", "pandas", "polars", "torch", "jax", "jaxlib", "tensorflow", "cupy"):
            return self.table(v, name, depth)
        if name == "deque" and root == "collections":
            return self.listed(name, list(v), len(v), depth)
        own = self.fields(v, kind)
        # What the user wrote is shown by its fields. A library's object has its own way, but Django's would ask the database.
        mine = root == "__main__" or bool(_module_file(kind))
        described = kind.__repr__ is not object.__repr__ and root != "django"
        if own is not None and (mine or not described or hasattr(kind, "model_fields") or hasattr(kind, "__dataclass_fields__")):
            return self.props(name, own, depth)
        return _text(_cut(repr(v)) if described else name + " {…}")

    def fields(self, v, kind):
        """Without running properties: looking at a value must not do anything."""
        if hasattr(kind, "model_fields"):
            order = kind.model_fields
            data = object.__getattribute__(v, "__dict__")
            return [(k, data[k]) for k in order if k in data] + [(k, x) for k, x in data.items() if k not in order]
        found = []
        for base in reversed(kind.__mro__):
            slots = base.__dict__.get("__slots__", ())
            for slot in (slots,) if isinstance(slots, str) else slots:
                if slot in ("__dict__", "__weakref__"):
                    continue
                try:
                    found.append((slot, object.__getattribute__(v, slot)))
                except AttributeError:
                    pass
        try:
            data = object.__getattribute__(v, "__dict__")
        except AttributeError:
            return found or None
        return found + [(k, x) for k, x in list(data.items()) if not (str(k).startswith("__") or k == "_sa_instance_state")]

    def error(self, v, depth):
        try:
            message = str(v)
        except Exception:
            message = ""
        extra = [(k, x) for k, x in getattr(v, "__dict__", {}).items() if not k.startswith("__")]
        cause = v.__cause__ or (None if v.__suppress_context__ else v.__context__)
        if cause is not None:
            extra.append(("cause", cause))
        inner = getattr(v, "exceptions", None)
        if isinstance(inner, tuple):
            extra.append(("exceptions", inner))
        name = type(v).__name__
        stack = _error_stack(v)
        p = self.props("", extra, depth)["p"]
        return {"t": "error", "name": name, "m": _cut(message, MAX_STRING), "stack": "%s: %s\n%s" % (name, _cut(message, 2000), stack), "p": p}

    def table(self, v, name, depth):
        """Rows and columns: their size, and how they start."""
        if name == "DataFrame":
            rows = v.head(5)
            rows = rows.to_dicts() if hasattr(rows, "to_dicts") else rows.to_dict("records")
            return self.props("DataFrame %d×%d" % (v.shape[0], v.shape[1]), [("columns", [str(c) for c in list(v.columns)[:MAX_ITEMS]]), ("head", rows)], depth)
        if name == "Series":
            size = len(v)
            head = v.head(MAX_ITEMS)
            head = head.to_list() if hasattr(head, "to_list") else list(head)
            return self.listed("Series %s" % v.dtype, head, size, depth)
        shape = getattr(v, "shape", None)
        if shape is None or not hasattr(v, "tolist"):
            return _text(_cut(repr(v)))
        shape = tuple(shape)
        if not shape:
            return {"t": "prim", "v": _cut(repr(v.tolist()))}
        few = v[:10] if len(shape) > 1 else v[:MAX_ITEMS]
        for axis in range(1, len(shape)):
            few = few[(slice(None),) * axis + (slice(0, 20),)]
        if hasattr(few, "detach"):
            few = few.detach().cpu()
        return self.listed("%s %s %s" % (name, "×".join(map(str, shape)), str(v.dtype).replace("torch.", "")), few.tolist(), shape[0], depth)


def _is_enum(v):
    # Without importing enum, which starts as slow as all the rest here.
    enum = sys.modules.get("enum")
    return enum is not None and isinstance(v, enum.Enum)


def _module_file(kind):
    module = sys.modules.get(kind.__module__)
    name = getattr(module, "__file__", None)
    return name and _user_file(name)


def _values(args):
    copy = Copy()
    return [copy.of(a) for a in args]


# --- Sending ----------------------------------------------------------------------------------------------------------

def _servers():
    """The windows of the editor whose folders hold this program, the closest folder first."""
    found = []
    folder = os.path.join(HOME, "servers")
    try:
        names = os.listdir(folder)
    except OSError:
        return found
    here = {os.path.normcase(START_DIR), os.path.normcase(os.path.realpath(START_DIR))}
    for name in names:
        if not name.endswith(".json"):
            continue
        try:
            with open(os.path.join(folder, name), encoding="utf-8") as file:
                data = json.load(file)
            data["file"] = name
            depth = -1
            for root in data["folders"]:
                for path in {os.path.normcase(root), os.path.normcase(os.path.realpath(root))}:
                    if any(cwd == path or cwd.startswith(path.rstrip(os.sep) + os.sep) for cwd in here):
                        depth = max(depth, len(path))
            if depth >= 0:
                found.append((depth, data))
        except Exception:
            continue
    found.sort(key=lambda pair: -pair[0])
    return [data for _, data in found]


def _post(server, body):
    # The C module: no import to wait for, and nobody has replaced it.
    import _socket

    sock = _socket.socket(_socket.AF_INET, _socket.SOCK_STREAM)
    try:
        sock.settimeout(3)
        sock.connect(("127.0.0.1", server["port"]))
        head = "POST /batch HTTP/1.1\r\nhost: 127.0.0.1\r\nconnection: close\r\nx-kunai-token: %s\r\ncontent-type: application/json\r\ncontent-length: %d\r\n\r\n" % (server["token"], len(body))
        sock.sendall(head.encode() + body)
        return b" 204" in sock.recv(64)
    except OSError:
        return False
    finally:
        sock.close()


class Sender:
    """Collects for a moment and sends from a thread that ends when there is nothing left."""

    def __init__(self):
        self.reset()

    def reset(self):
        # Also in a forked child, where the thread is gone and a lock may be held by nobody.
        self.lock = _thread.allocate_lock()
        self.sending = _thread.allocate_lock()
        self.entries = []
        self.dropped = 0
        self.running = False
        self.closing = False
        self.count = 0
        self.session = None

    def push(self, level, method, args, stack, at=None):
        entry = {"level": level, "method": method, "args": args, "stack": stack, "time": int(time.time() * 1000)}
        if at:
            entry["at"] = at
        with self.lock:
            if len(self.entries) >= 500:
                del self.entries[0]
                self.dropped += 1
            self.entries.append(entry)
            start = not self.running and not self.closing
            if start:
                self.running = True
        if start:
            try:
                _spawn(self.work, ())
            except Exception:
                # The interpreter is on its way out.
                self.running = False
                self.flush()
        elif self.closing:
            self.flush()

    def work(self):
        while True:
            for _ in range(8):
                if self.closing:
                    break
                _sleep(0.005)
            self.flush()
            with self.lock:
                if not self.entries or self.closing:
                    self.running = False
                    return

    def flush(self):
        try:
            with self.sending:
                with self.lock:
                    entries, self.entries = self.entries, []
                    dropped, self.dropped = self.dropped, 0
                more = watcher.take()
                if not entries and not more:
                    return
                if self.session is None:
                    self.session = _describe()
                self.count += 1
                batch = {"id": "%s.%d" % (self.session["id"], self.count), "session": self.session, "entries": entries}
                batch.update(more)
                if dropped:
                    batch["dropped"] = dropped
                body = _dumps(batch).encode()
                if not _post(State.server, body):
                    # The window was reloaded: it may listen somewhere else now.
                    again = _servers()
                    if again and (again[0]["port"], again[0]["token"]) != (State.server["port"], State.server["token"]):
                        State.server = again[0]
                        _post(State.server, body)
        except Exception:
            if os.environ.get("KUNAI_DEBUG"):
                raise

    def close(self):
        self.closing = True
        self.flush()

    def pause(self):
        """Before a fork: python warns about a program with threads."""
        if self.running:
            self.closing = True
            end = _clock() + 1
            while self.running and _clock() < end:
                _sleep(0.001)
            self.closing = False
            _sleep(0.001)


sender = Sender()


class Watcher:
    """Asks now and then what the editor wants, and brings it the coverage."""

    def __init__(self):
        self.probes = None
        self.version = 0
        self.changed = None
        self.running = False
        self.wake = None

    def path(self):
        return os.path.join(HOME, "servers", State.server["file"])

    def look(self):
        try:
            changed = os.stat(self.path()).st_mtime_ns
            if changed == self.changed:
                return
            self.changed = changed
            servers = _servers()
            if servers:
                State.server = servers[0]
                self.apply()
        except OSError:
            pass

    def apply(self):
        control = State.server.get("control") or {}
        if control.get("version", 0) == self.version:
            return
        self.version = control.get("version", 0)
        wanted = control.get("coverage") or control.get("predict") or any(p.lower().endswith((".py", ".pyw")) for p in control.get("points") or ())
        if self.probes is None:
            if not wanted:
                return
            self.probes = _load("kunai_probes").probes
        self.probes.apply(control)

    def take(self):
        return self.probes.take() if self.probes is not None else {}

    def start(self):
        self.running = True
        self.wake = _thread.allocate_lock()
        self.wake.acquire()
        try:
            _spawn(self.work, (self.wake,))
        except Exception:
            self.running = False

    def work(self, wake):
        try:
            while not wake.acquire(True, 0.3):
                self.look()
                if self.probes is not None and (self.probes.fresh or self.probes.uncovered):
                    sender.flush()
        except Exception:
            if os.environ.get("KUNAI_DEBUG"):
                raise
        finally:
            self.running = False

    def pause(self):
        if self.running:
            self.wake.release()
            end = _clock() + 1
            while self.running and _clock() < end:
                _sleep(0.0005)
            _sleep(0.001)


watcher = Watcher()


def _load(name):
    import _frozen_importlib_external

    sys.modules.setdefault("kunai_hook", sys.modules[__name__])
    spec = _frozen_importlib_external.PathFinder.find_spec(name, [HERE])
    module = type(sys)(name)
    module.__spec__, module.__loader__, module.__file__ = spec, spec.loader, spec.origin
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


def _describe():
    # Now and not at the start: only a running program knows its name.
    argv = list(getattr(sys, "argv", None) or [""])
    main = argv[0]
    name = os.path.basename(main)
    if name == "__main__.py":
        name = os.path.basename(os.path.dirname(main))
    kind = ""
    tool = False
    children = sys.modules.get("multiprocessing.process")
    if children is not None and children.parent_process() is not None:
        kind = "|child"
        # The workers of a pool belong together. The one that uvicorn starts again after a change is a new run.
        tool = "uvicorn" not in sys.modules
    elif os.environ.get("RUN_MAIN") == "true" or os.environ.get("WERKZEUG_RUN_MAIN") == "true":
        kind = "|reloaded"
    session = {
        "id": "%d.0.%d" % (os.getpid(), int(time.time() * 1000)),
        "key": "%s|py %s%s" % (START_DIR, " ".join(argv), kind),
        "kind": "node",
        "language": "python",
        # Logpoints do not need a restart.
        "live": sys.version_info >= (3, 12),
        "instrumented": watcher.probes is not None,
        "name": name or "python",
        "cwd": START_DIR,
        "pid": os.getpid(),
        "ppid": os.getppid(),
    }
    if tool:
        session["tool"] = True
    return session


# --- What is watched --------------------------------------------------------------------------------------------------

_busy = set()


def _quietly(watch):
    """Runs our side of a call: at most once at a time in a thread, and never with an error."""

    def run(*args):
        me = _ident()
        if me in _busy:
            return None
        _busy.add(me)
        try:
            return watch(*args)
        except Exception:
            if os.environ.get("KUNAI_DEBUG"):
                raise
        finally:
            _busy.discard(me)

    return run


def _like(wrapper, original):
    for name in ("__module__", "__name__", "__qualname__", "__doc__", "__defaults__", "__kwdefaults__"):
        if name.endswith("defaults__"):
            continue
        try:
            setattr(wrapper, name, getattr(original, name))
        except (AttributeError, TypeError):
            pass
    wrapper.__wrapped__ = original
    return wrapper


@_quietly
def _saw_print(frame, args, file):
    # Only what the user's own lines print: libraries print too.
    if not _user_file(frame.f_code.co_filename):
        return
    level = "log"
    if file is not None and file is not sys.stdout:
        if file is not sys.stderr:
            return
        level = "warn"
    if len(args) == 1 and isinstance(args[0], str) and not args[0].strip():
        return
    sender.push(level, "print", _values(args), _stack(frame))


def _printer(original):
    """For functions that show their arguments: print, pprint, rich.print."""

    def print(*args, **options):
        result = original(*args, **options)
        if args:
            _saw_print(sys._getframe(1), args, options.get("file"))
        return result

    return _like(print, original)


def _report(error, method, frame=None):
    if isinstance(error, (KeyboardInterrupt, SystemExit, GeneratorExit)):
        return
    stack = _error_stack(error) or (frame and _stack(frame)) or ""
    if stack:
        sender.push("error", method, _values([error]), stack)


_uncaught = []


def _report_once(error):
    if error is None or any(error is e for e in _uncaught):
        return
    _uncaught[:] = [error]
    _report(error, "uncaught")


_saw_uncaught = _quietly(_report_once)


def _watch_errors():
    before = sys.excepthook

    def excepthook(kind, value, tb):
        _saw_uncaught(value)
        return before(kind, value, tb)

    sys.excepthook = _like(excepthook, before)


@_quietly
def _saw_record(record):
    level = "error" if record.levelno >= 40 else "warn" if record.levelno >= 30 else "log"
    path = _user_file(record.pathname)
    error = record.exc_info[1] if isinstance(record.exc_info, tuple) else None
    if not path:
        # A library's messages are its own, but a server also tells there which of the user's lines failed.
        if error is not None:
            _report_once(error)
        return
    frame = sys._getframe(2)
    while frame is not None and not (frame.f_code.co_filename == record.pathname and frame.f_lineno == record.lineno):
        frame = frame.f_back
    message = record.msg if not isinstance(record.msg, str) and not record.args else record.getMessage()
    sender.push(level, "logging", _values([message] if error is None else [message, error]), _stack(frame) if frame else _line(path, record.lineno, record.funcName or "<module>"))


def _patch_logging(module):
    original = module.Logger.handle

    def handle(self, record):
        _saw_record(record)
        return original(self, record)

    module.Logger.handle = _like(handle, original)


def _patch_threading(module):
    if watcher.probes is not None and watcher.probes.tracing:
        module.settrace(watcher.probes.outside)
    before = getattr(module, "excepthook", None)
    if before is None:
        return

    def excepthook(args):
        _saw_uncaught(args.exc_value)
        return before(args)

    module.excepthook = _like(excepthook, before)


def _patch_multiprocessing(module):
    # A child of multiprocessing ends without atexit.
    module.register_after_fork(sender, lambda s: module.Finalize(None, s.flush, exitpriority=-1000))


def _patch_traceback(module):
    original = module.print_exc

    def print_exc(*args, **options):
        frame = sys._getframe(1)
        error = sys.exc_info()[1]
        result = original(*args, **options)
        if error is not None and _user_file(frame.f_code.co_filename):
            _quietly(lambda: sender.push("error", "print_exc", _values([error]), _stack(frame)))()
        return result

    module.print_exc = _like(print_exc, original)


def _patch_function(*names):
    def patch(module):
        for name in names:
            original = getattr(module, name, None)
            if original is not None:
                setattr(module, name, _printer(original))

    return patch


def _patch_console(module):
    original = module.Console.print

    def print(self, *args, **options):
        result = original(self, *args, **options)
        if args:
            _saw_print(sys._getframe(1), args, None)
        return result

    module.Console.print = _like(print, original)


def _patch_icecream(module):
    kind = module.IceCreamDebugger
    original = kind.__call__

    def __call__(self, *args):
        # It reads the line of its caller two frames up, so it has to be the one that is called.
        frame = sys._getframe(1)
        if args and self.enabled:
            _saw_print(frame, args, None)
        return original(self, *args)

    kind.__call__ = _like(__call__, original)


def _patch_loguru(module):
    original = module.Logger._log

    @_quietly
    def saw(self, frame, level, options, message, args, kwargs):
        core = self._core
        number = level if isinstance(level, int) else core.levels[level].no
        while frame is not None and frame.f_globals.get("__name__") == "loguru._logger":
            frame = frame.f_back
        if number < core.min_level or frame is None or not _user_file(frame.f_code.co_filename):
            return
        if isinstance(message, str) and (args or kwargs):
            message = message.format(*args, **kwargs)
        error = options[0] if isinstance(options[0], BaseException) else sys.exc_info()[1] if options[0] else None
        sender.push("error" if number >= 40 else "warn" if number >= 30 else "log", "logging", _values([message] if error is None else [message, error]), _stack(frame))

    def _log(self, level, from_decorator, options, message, args, kwargs):
        saw(self, sys._getframe(1), level, options, message, args, kwargs)
        # It counts the calls up to the user's line, and this is one more.
        return original(self, level, from_decorator, (options[0], options[1] + 1) + tuple(options[2:]), message, args, kwargs)

    module.Logger._log = _like(_log, original)


# Requests

def _body(kind, content):
    if content and len(content) <= MAX_BODY and JSON_TYPE.search(kind or ""):
        try:
            return json.loads(content)
        except ValueError:
            pass
    return None


@_quietly
def _saw_request(stack, start, verb, url, status, reason="", received=None, sent=None, error=None):
    if not stack:
        return
    ok = error is None and 0 < status < 400
    text = "%s %s → %s%s · %d ms" % (verb, url, status or "failed", "" if ok or not reason else " " + reason, round((_clock() - start) * 1000))
    args = [_text(text)]
    copy = Copy()
    if error is not None:
        received = error
    if sent is not None:
        pairs = [["sent", copy.of(sent)]]
        if received is not None:
            pairs.append(["received", copy.of(received)])
        args.append({"t": "object", "c": "Object", "p": pairs})
    elif received is not None:
        args.append(copy.of(received))
    sender.push("network" if ok else "error", "fetch", args, stack)


_inside = set()


def _patch_requests(module):
    original = module.Session.send

    def send(self, request, **options):
        me = _ident()
        # A redirect calls it again.
        if me in _inside:
            return original(self, request, **options)
        _inside.add(me)
        stack = _stack(sys._getframe(1))
        start = _clock()
        sent = _body(request.headers.get("content-type"), request.body if isinstance(request.body, (str, bytes)) else None)
        try:
            response = original(self, request, **options)
        except Exception as error:
            _saw_request(stack, start, request.method, request.url, 0, "", None, sent, error)
            raise
        finally:
            _inside.discard(me)
        content = None if options.get("stream") else response.content
        _saw_request(stack, start, request.method, request.url, response.status_code, response.reason, _body(response.headers.get("content-type"), content), sent)
        return response

    module.Session.send = _like(send, original)


def _patch_urllib(module):
    original = module.OpenerDirector.open

    def open(self, url, *args, **options):
        me = _ident()
        if me in _inside:
            return original(self, url, *args, **options)
        _inside.add(me)
        stack = _stack(sys._getframe(1))
        start = _clock()
        full = url if isinstance(url, str) else url.full_url
        verb = "GET" if isinstance(url, str) else url.get_method()
        if isinstance(url, str) and (args and args[0] is not None or options.get("data") is not None):
            verb = "POST"
        web = full.startswith(("http:", "https:"))
        try:
            response = original(self, url, *args, **options)
        except Exception as error:
            code = getattr(error, "code", None)
            if web:
                _saw_request(stack, start, verb, full, code or 0, str(getattr(error, "reason", "")) if code else "", None, None, None if code else error)
            raise
        finally:
            _inside.discard(me)
        # Its body can be read only once, and that is for the user.
        if web:
            _saw_request(stack, start, verb, full, getattr(response, "status", 0) or 200, getattr(response, "reason", "") or "")
        return response

    module.OpenerDirector.open = _like(open, original)


_asked = None


def _keep_stack(original):
    """An async request runs later, in a task that does not know who asked. So its stack is taken when it is made."""

    def request(*args, **options):
        stack = _stack(sys._getframe(1))
        made = original(*args, **options)
        if not stack or not hasattr(made, "send") or _asked.get():
            return made

        async def run():
            token = _asked.set(stack)
            try:
                return await made
            finally:
                _asked.reset(token)

        return run()

    marks = sys.modules.get("inspect")
    if hasattr(marks, "markcoroutinefunction"):
        marks.markcoroutinefunction(request)
    return _like(request, original)


def _need_context():
    global _asked
    if _asked is None:
        import _contextvars

        _asked = _contextvars.ContextVar("kunai", default=None)


def _patch_httpx(module):
    _need_context()

    def finish(stack, start, request, response, options, sent):
        content = None if options.get("stream") else response.content
        _saw_request(stack, start, request.method, str(request.url), response.status_code, response.reason_phrase, _body(response.headers.get("content-type"), content), sent)

    def sent_by(request):
        try:
            return _body(request.headers.get("content-type"), request.content)
        except Exception:
            return None

    sync = module.Client.send

    def send(self, request, **options):
        stack = _stack(sys._getframe(1))
        start = _clock()
        sent = sent_by(request)
        try:
            response = sync(self, request, **options)
        except Exception as error:
            _saw_request(stack, start, request.method, str(request.url), 0, "", None, sent, error)
            raise
        finish(stack, start, request, response, options, sent)
        return response

    module.Client.send = _like(send, sync)
    later = module.AsyncClient.send

    async def asend(self, request, **options):
        stack = _asked.get() or _stack(sys._getframe(1))
        start = _clock()
        sent = sent_by(request)
        try:
            response = await later(self, request, **options)
        except Exception as error:
            _saw_request(stack, start, request.method, str(request.url), 0, "", None, sent, error)
            raise
        finish(stack, start, request, response, options, sent)
        return response

    module.AsyncClient.send = _like(asend, later)
    for name in ("get", "options", "head", "post", "put", "patch", "delete", "request"):
        setattr(module.AsyncClient, name, _keep_stack(getattr(module.AsyncClient, name)))


def _patch_aiohttp(module):
    original = module.ClientSession._request

    def _request(self, method, url, **options):
        stack = _stack(sys._getframe(1))
        made = original(self, method, url, **options)

        async def run():
            start = _clock()
            sent = options.get("json")
            try:
                response = await made
            except Exception as error:
                _saw_request(stack, start, method, str(url), 0, "", None, sent, error)
                raise
            # Reading the body here could change what the program does with it.
            _saw_request(stack, start, method, str(response.url), response.status, response.reason, None, sent)
            return response

        return run()

    module.ClientSession._request = _like(_request, original)


def _patch_pytest(module):
    original = module.TestReport.from_item_and_call.__func__

    def from_item_and_call(cls, item, call):
        report = original(cls, item, call)
        if call.excinfo is not None and report.outcome == "failed" and not item.get_closest_marker("xfail"):
            _quietly(_report)(call.excinfo.value, "uncaught")
        return report

    module.TestReport.from_item_and_call = classmethod(_like(from_item_and_call, original))


def _patch_flask(module):
    # In debug mode it goes to a page and not to the log.
    original = module.Flask.handle_exception

    def handle_exception(self, error):
        _saw_uncaught(error)
        return original(self, error)

    module.Flask.handle_exception = _like(handle_exception, original)


PATCHES = {
    "flask.app": _patch_flask,
    "logging": _patch_logging,
    "threading": _patch_threading,
    "traceback": _patch_traceback,
    "multiprocessing.util": _patch_multiprocessing,
    "pprint": _patch_function("pprint", "pp"),
    "rich": _patch_function("print"),
    "rich.console": _patch_console,
    "icecream.icecream": _patch_icecream,
    "loguru._logger": _patch_loguru,
    "click.utils": _patch_function("echo"),
    "_pytest.reports": _patch_pytest,
}
NETWORK = {
    "requests.sessions": _patch_requests,
    "urllib.request": _patch_urllib,
    "httpx._client": _patch_httpx,
    "aiohttp.client": _patch_aiohttp,
}


class Finder:
    """Waits for the modules to watch: importing them here would make every program start later."""

    def __init__(self, patches):
        self.patches = patches

    def find_spec(self, name, path=None, target=None):
        patch = self.patches.get(name)
        if patch is None:
            return None
        del self.patches[name]
        for finder in list(sys.meta_path):
            find = getattr(finder, "find_spec", None)
            spec = find(name, path, target) if finder is not self and find else None
            if spec is not None:
                break
        else:
            return None
        loader = spec.loader
        if type(loader).__name__ in ("SourceFileLoader", "SourcelessFileLoader"):
            run = loader.exec_module

            def exec_module(module):
                run(module)
                _quietly(patch)(module)

            loader.exec_module = exec_module
        return spec


def start():
    argv = getattr(sys, "argv", None) or [""]
    # Tools that install or build, and the editor's own.
    if re.search(r"(^|[\\/])(pip3?(\.\d+)?|pipx|uv|poetry|conda|virtualenv|debugpy|jedi-language-server|pylsp|ruff|black|mypy|pyright)(\.exe)?$", argv[0]):
        return
    servers = _servers()
    if not servers:
        return
    State.server = servers[0]
    folders = {os.path.normcase(p) for f in State.server["folders"] for p in (os.path.normpath(f), os.path.realpath(f))}
    State.roots = tuple(f.rstrip(os.sep) + os.sep for f in folders)
    State.stdlib = tuple({os.path.normcase(os.path.dirname(os.path.realpath(os.__file__))) + os.sep, os.path.normcase(os.path.dirname(os.path.abspath(os.__file__))) + os.sep, HERE + os.sep})

    import atexit
    import builtins

    builtins.print = _printer(builtins.print)
    _watch_errors()

    patches = dict(PATCHES)
    if State.server.get("network", True):
        patches.update(NETWORK)
    for name in list(patches):
        module = sys.modules.get(name)
        if module is not None:
            _quietly(patches.pop(name))(module)
    sys.meta_path.insert(0, Finder(patches))

    def end():
        # Something else took over sys.excepthook.
        _saw_uncaught(getattr(sys, "last_value", None))
        sender.close()

    atexit.register(end)
    if hasattr(os, "register_at_fork"):

        def before():
            watcher.pause()
            sender.pause()

        def child():
            sender.reset()
            watcher.start()

        os.register_at_fork(before=before, after_in_parent=watcher.start, after_in_child=child)
    try:
        watcher.apply()
        if watcher.probes is not None and sys.version_info < (3, 12):
            watcher.probes.trace()
    except Exception:
        if os.environ.get("KUNAI_DEBUG"):
            raise
    watcher.start()
