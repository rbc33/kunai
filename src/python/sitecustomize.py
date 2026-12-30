# Kunai: python imports this module by itself when it starts, because its folder is in PYTHONPATH.
# It must work in every version, never fail, and let the real sitecustomize (Homebrew has one) run as always.
import os
import sys


def _start():
    here = os.path.dirname(os.path.abspath(__file__))
    kept = [p for p in sys.path if os.path.normcase(os.path.abspath(p or ".")) != os.path.normcase(here)]
    # The editor only knows how to add ":folder". If there was nothing before it, python reads the empty part as "."
    if os.environ.get("PYTHONPATH") == os.pathsep + here:
        os.environ["PYTHONPATH"] = here
        try:
            kept.remove(os.getcwd())
        except (ValueError, OSError):
            pass
    try:
        if sys.version_info >= (3, 8) and not os.environ.get("KUNAI_DISABLE"):
            import kunai_hook  # noqa

            kunai_hook.start()
    except Exception:
        if os.environ.get("KUNAI_DEBUG"):
            raise
    finally:
        # The programs that this one starts still find it: they read the variable.
        sys.path[:] = kept


def _next():
    if sys.version_info < (3, 4):
        return
    import _frozen_importlib_external

    spec = _frozen_importlib_external.PathFinder.find_spec("sitecustomize", sys.path)
    if spec is None or spec.loader is None:
        return
    module = type(sys)("sitecustomize")
    module.__spec__ = spec
    module.__loader__ = spec.loader
    module.__file__ = spec.origin
    module.__package__ = ""
    sys.modules["sitecustomize"] = module
    spec.loader.exec_module(module)


_start()
_next()
