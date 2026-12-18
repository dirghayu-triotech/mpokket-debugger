"""The AI Engine's own ASGI app, with an opt-in trace of every pipeline step.

Started by the lab (lib/engine.js) as the *private* engine, with cwd = mpokket-aiengine:

    uvicorn lab_trace_asgi:app --app-dir local-dev/ai-engine-lab/py --host 127.0.0.1 --port 4013

The engine source is NOT changed. At import time this module wraps, on the engine's classes,
every method that `generate_with_v2_artifacts` calls (see pipeline_map.py), their rule
children, `_override_condition` and `_post_chat_completion`. A wrapper records nothing unless
the request carried `x-lab-trace: 1`; then, for each step, it records whether it ran, how long
it took, which LLM phases it called (phase name and time only, never the payload), which
condition rows and data pointers it changed (before -> after), and every `_override_condition`
call. The trace is added to the JSON response as `_labTrace`.
"""
from __future__ import annotations

import contextvars
import functools
import inspect
import json
import os
import sys
import threading
import time
from pathlib import Path

ENGINE_DIR = Path(os.getcwd())
sys.path.insert(0, str(ENGINE_DIR))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import asgi as _engine_asgi  # noqa: E402  (the engine's own app)
from app import qa_parameter_result as _v1  # noqa: E402
from app import qa_parameter_result_v2 as _v2  # noqa: E402

import pipeline_map  # noqa: E402

TRACE_PATHS = {"/api/qa-parameter-result-v2"}
MAX_DIFF = 400
MAX_ENTRIES = 5000
CLIP = 400

_CURRENT: contextvars.ContextVar["Trace | None"] = contextvars.ContextVar("lab_trace", default=None)
_ACTIVE: list["Trace"] = []          # fallback for LLM calls made from pool threads (no context copy)
_ACTIVE_LOCK = threading.Lock()


def _clip(v, n=CLIP):
    s = v if isinstance(v, str) else json.dumps(v, ensure_ascii=False, default=str)
    return s if len(s) <= n else s[: n - 1] + "…"


def flatten_conditions(cr) -> dict:
    """{"Param › Sub › Condition": {status, reason, evidence}} for the engine's condition_results shape."""
    out = {}
    if not isinstance(cr, dict):
        return out
    for p, pv in cr.items():
        subs = pv.get("subParameters") if isinstance(pv, dict) else None
        if not isinstance(subs, dict):
            continue
        for s, sv in subs.items():
            conds = sv.get("conditions") if isinstance(sv, dict) else None
            if not isinstance(conds, dict):
                continue
            for c, cv in conds.items():
                if isinstance(cv, dict):
                    out[f"{p} › {s} › {c}"] = {
                        "status": cv.get("status"),
                        "reason": _clip(cv.get("reason_notes") or cv.get("reason") or ""),
                        "evidence": _clip(cv.get("evidence") or ""),
                        "fallback": bool(cv.get("_v2_fallback")),
                    }
    return out


def flatten_pointers(obj, prefix="", depth=0, out=None) -> dict:
    out = {} if out is None else out
    if depth > 6:
        out[prefix or "(root)"] = _clip(obj)
        return out
    if isinstance(obj, dict):
        if not obj and prefix:
            out[prefix] = "{}"
        for k, v in obj.items():
            if k == "llm_token_usage":
                continue
            flatten_pointers(v, f"{prefix}.{k}" if prefix else str(k), depth + 1, out)
    elif isinstance(obj, list) and len(obj) <= 30 and any(isinstance(x, (dict, list)) for x in obj):
        for i, v in enumerate(obj):
            flatten_pointers(v, f"{prefix}[{i}]", depth + 1, out)
    else:
        out[prefix or "(root)"] = _clip(obj)
    return out


def diff(before: dict, after: dict) -> list:
    rows = []
    for k in list(before.keys()) + [k for k in after.keys() if k not in before]:
        b, a = before.get(k), after.get(k)
        if b != a:
            rows.append({"key": k, "before": b, "after": a})
            if len(rows) >= MAX_DIFF:
                rows.append({"key": "…", "before": None, "after": f"more changes not shown (limit {MAX_DIFF})"})
                break
    return rows


class Trace:
    def __init__(self):
        self.t0 = time.perf_counter()
        self.started_at = time.strftime("%Y-%m-%dT%H:%M:%S")
        self.entries: list[dict] = []
        self.stack: list[dict] = []
        self.final: dict = {}
        self.truncated = False
        self.lock = threading.Lock()
        self.main_thread = None

    def now_ms(self):
        return round((time.perf_counter() - self.t0) * 1000, 1)

    def push(self, name, kind="step"):
        parent = self.stack[-1] if self.stack else None
        e = {"i": len(self.entries), "name": name, "kind": kind, "parent": parent["i"] if parent else None,
             "depth": len(self.stack), "startMs": self.now_ms(), "ms": None, "error": None,
             "llmCalls": [], "overrides": [], "cond": None, "ptr": None}
        with self.lock:
            if len(self.entries) >= MAX_ENTRIES:
                self.truncated = True
                return None
            self.entries.append(e)
        self.stack.append(e)
        return e

    def pop(self, e):
        e["ms"] = round(self.now_ms() - e["startMs"], 1)
        if self.stack and self.stack[-1] is e:
            self.stack.pop()

    def to_json(self):
        return {"version": 1, "startedAt": self.started_at, "durationMs": self.now_ms(), "entries": self.entries,
                "final": self.final, "truncated": self.truncated}


def _trace_for_thread():
    t = _CURRENT.get()
    if t is not None:
        return t, True
    with _ACTIVE_LOCK:
        return (_ACTIVE[-1], False) if len(_ACTIVE) == 1 else (None, False)


# ---------------------------------------------------------------- wrappers

_COND_ARGS = ("condition_results",)
_PTR_ARGS = ("extracted_data_pointers", "pointers")


def _wrap_step(cls, name):
    orig = cls.__dict__[name]
    try:
        sig = inspect.signature(orig)
    except (TypeError, ValueError):
        sig = None

    @functools.wraps(orig)
    def wrapper(self, *args, **kwargs):
        trace = _CURRENT.get()
        if trace is None or threading.get_ident() != trace.main_thread or (trace.stack and trace.stack[-1]["name"] == name):
            return orig(self, *args, **kwargs)
        cond_obj = ptr_obj = None
        if sig is not None:
            try:
                bound = sig.bind_partial(self, *args, **kwargs).arguments
                cond_obj = next((bound[a] for a in _COND_ARGS if a in bound), None)
                ptr_obj = next((bound[a] for a in _PTR_ARGS if a in bound), None)
            except TypeError:
                pass
        try:
            cb = flatten_conditions(cond_obj) if isinstance(cond_obj, dict) else None
            pb = flatten_pointers(ptr_obj) if isinstance(ptr_obj, dict) else None
        except Exception:  # tracing must never break the engine
            cb = pb = None
        e = trace.push(name)
        if e is None:
            return orig(self, *args, **kwargs)
        try:
            ret = orig(self, *args, **kwargs)
        except Exception as exc:
            e["error"] = f"{type(exc).__name__}: {_clip(str(exc), 300)}"
            trace.pop(e)
            raise
        try:
            ret_c = flatten_conditions(ret) if isinstance(ret, dict) else {}
            if cb is not None:
                after = ret_c if ret_c and ret is not cond_obj else flatten_conditions(cond_obj)
                e["cond"] = {"rows": len(after), "diff": diff(cb, after)}
            elif ret_c:
                e["cond"] = {"rows": len(ret_c), "produced": True, "diff": diff({}, ret_c)}
            if pb is not None:
                after_obj = ret if isinstance(ret, dict) and not ret_c and ret is not ptr_obj else ptr_obj
                e["ptr"] = {"diff": diff(pb, flatten_pointers(after_obj))}
            elif isinstance(ret, dict) and not ret_c and name == "_request_v2_data_pointer_extraction":
                e["ptr"] = {"produced": True, "diff": diff({}, flatten_pointers(ret))}
        except Exception as exc:
            e["traceError"] = _clip(str(exc), 200)
        trace.pop(e)
        return ret

    wrapper.__lab_traced__ = True
    setattr(cls, name, wrapper)


def _wrap_override(cls):
    orig = cls.__dict__["_override_condition"]

    @functools.wraps(orig)
    def wrapper(self, condition_results, parameter, subparameter, condition, passed, evidence, reason_notes, timestamp, *a, **k):
        trace = _CURRENT.get()
        if trace is not None and threading.get_ident() == trace.main_thread and trace.stack:
            path = []
            e = trace.stack[-1]
            for s in trace.stack[1:]:
                path.append(s["name"])
            before = None
            try:
                found = self._lookup_by_normalized_key(condition_results, parameter) or {}
                found = self._lookup_by_normalized_key(found.get("subParameters", {}), subparameter) or {}
                found = self._lookup_by_normalized_key(found.get("conditions", {}), condition)
                before = found.get("status") if isinstance(found, dict) else None
            except Exception:
                pass
            if len(e["overrides"]) < 200:
                e["overrides"].append({"parameter": parameter, "subparameter": subparameter, "condition": condition,
                                       "before": before, "status": "PASS" if passed else "FAIL",
                                       "evidence": _clip(evidence or "", 300), "note": _clip(reason_notes or "", 400),
                                       "timestamp": timestamp, "by": path})
        return orig(self, condition_results, parameter, subparameter, condition, passed, evidence, reason_notes, timestamp, *a, **k)

    wrapper.__lab_traced__ = True
    cls._override_condition = wrapper


def _wrap_llm(cls):
    orig = cls.__dict__["_post_chat_completion"]

    @functools.wraps(orig)
    def wrapper(self, payload, phase, *a, **k):
        trace, own = _trace_for_thread()
        if trace is None:
            return orig(self, payload, phase, *a, **k)
        t = time.perf_counter()
        ok, err = True, None
        try:
            return orig(self, payload, phase, *a, **k)
        except Exception as exc:
            ok, err = False, f"{type(exc).__name__}"
            raise
        finally:
            rec = {"phase": str(phase), "ms": round((time.perf_counter() - t) * 1000, 1), "ok": ok, "error": err,
                   "thread": "main" if own and threading.get_ident() == trace.main_thread else "worker"}
            with trace.lock:
                target = trace.stack[-1] if trace.stack else None
                if target is not None and len(target["llmCalls"]) < 100:
                    target["llmCalls"].append(rec)

    wrapper.__lab_traced__ = True
    cls._post_chat_completion = wrapper


def _wrap_root(cls, name):
    orig = cls.__dict__[name]

    @functools.wraps(orig)
    def wrapper(self, *args, **kwargs):
        trace = _CURRENT.get()
        if trace is None or trace.stack:
            return orig(self, *args, **kwargs)
        trace.main_thread = threading.get_ident()
        with _ACTIVE_LOCK:
            _ACTIVE.append(trace)
        e = trace.push(name, kind="root")
        try:
            ret = orig(self, *args, **kwargs)
            if name == "generate_with_v2_artifacts" and isinstance(ret, tuple) and len(ret) == 3:
                _, pointers, conditions = ret
                pre = pointers.get("v2_precheck") if isinstance(pointers, dict) else None
                trace.final = {
                    "conditions": flatten_conditions(conditions),
                    "pointers": json.loads(json.dumps(pointers, default=str)) if isinstance(pointers, dict) else None,
                    "speakerType": (pre or {}).get("speaker_type"),
                    "overdueBucket": (pre or {}).get("overdue_bucket"),
                }
            elif name == "extract_v2_customer_type" and isinstance(ret, dict):
                trace.final.setdefault("focusedCustomerType", ret.get("customer_type"))
            return ret
        except Exception as exc:
            e["error"] = f"{type(exc).__name__}: {_clip(str(exc), 300)}"
            raise
        finally:
            trace.pop(e)
            trace.stack.clear()
            with _ACTIVE_LOCK:
                if trace in _ACTIVE:
                    _ACTIVE.remove(trace)

    wrapper.__lab_traced__ = True
    setattr(cls, name, wrapper)


def _engine_classes():
    base = _v1.QAParameterResultService
    seen = []
    for mod in (_v1, _v2):
        for obj in vars(mod).values():
            if inspect.isclass(obj) and issubclass(obj, base) and obj not in seen:
                seen.append(obj)
    return seen


def install() -> dict:
    names = pipeline_map.traced_method_names(ENGINE_DIR)
    wrapped, classes = 0, _engine_classes()
    for cls in classes:
        for name in names:
            if name == "_override_condition":
                if name in cls.__dict__:
                    _wrap_override(cls)
                    wrapped += 1
                continue
            fn = cls.__dict__.get(name)
            if inspect.isfunction(fn) and not getattr(fn, "__lab_traced__", False):
                _wrap_step(cls, name)
                wrapped += 1
        if "_post_chat_completion" in cls.__dict__:
            _wrap_llm(cls)
            wrapped += 1
        for root in ("generate_with_v2_artifacts", "extract_v2_customer_type"):
            if inspect.isfunction(cls.__dict__.get(root)):
                _wrap_root(cls, root)
                wrapped += 1
    return {"methods": len(names), "wrapped": wrapped, "classes": len(classes)}


INSTALL_INFO = install()
_inner = _engine_asgi.app


async def app(scope, receive, send):
    """Pass-through, except: traced requests get `_labTrace` added to their JSON body."""
    if scope.get("type") == "http" and scope.get("path") == "/lab/trace-info":
        body = json.dumps({"traced": True, **INSTALL_INFO}).encode()
        await send({"type": "http.response.start", "status": 200, "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())]})
        await send({"type": "http.response.body", "body": body})
        return
    headers = dict(scope.get("headers") or [])
    if scope.get("type") != "http" or scope.get("path") not in TRACE_PATHS or headers.get(b"x-lab-trace") != b"1":
        await _inner(scope, receive, send)
        return

    trace = Trace()
    token = _CURRENT.set(trace)
    start, chunks = {}, []

    async def capture(msg):
        if msg["type"] == "http.response.start":
            start.update(msg)
        elif msg["type"] == "http.response.body":
            chunks.append(msg.get("body", b""))
        else:
            await send(msg)

    try:
        await _inner(scope, receive, capture)
    finally:
        _CURRENT.reset(token)
    body = b"".join(chunks)
    try:
        data = json.loads(body or b"{}")
        if isinstance(data, dict):
            data["_labTrace"] = trace.to_json()
            body = json.dumps(data, ensure_ascii=False, default=str).encode("utf-8")
    except ValueError:
        pass
    hdrs = [(k, v) for k, v in start.get("headers", []) if k.lower() != b"content-length"]
    hdrs.append((b"content-length", str(len(body)).encode()))
    await send({"type": "http.response.start", "status": start.get("status", 500), "headers": hdrs})
    await send({"type": "http.response.body", "body": body})
