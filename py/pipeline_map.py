"""Static map of the AI Engine's QA V2 pipeline, read from the engine source with `ast`.

Nothing is imported from the engine here; the source files are only parsed. Used by:
  * local-dev/scripts/build-ai-engine-html.py  (the "Engine pipeline" tab: every step, in order, with code)
  * py/lab_trace_asgi.py                        (which methods to wrap when tracing a run)

Every `self.<method>(...)` call in `generate_with_v2_artifacts` is one step, in source order.
"""
from __future__ import annotations

import ast
import re
from pathlib import Path

V2 = "app/qa_parameter_result_v2.py"
V1 = "app/qa_parameter_result.py"
ENTRY = "generate_with_v2_artifacts"
V2_CLASS = "QAParameterResultV2Service"
V1_CLASS = "QAParameterResultService"

# Bookkeeping calls: shown in the map but folded away by default and not traced.
PLUMBING = {
    "_begin_v2_llm_usage", "_consume_v2_llm_usage", "_load_v2_legends", "_load_json",
    "_warn_on_incomplete_v2_taxonomy", "_lookup_v2_result_entry", "_v2_parameter_result_has_rows",
    "_v2_scoped_legends_excluding_parameters", "_devanagari_share", "_strip_v2_large_crm_metadata",
    "_calculate_score",
}
# A child call inside a step is listed (and traced) when its name looks like a rule.
CHILD_RULE = re.compile(r"^_(apply|override|enforce|evaluate_required|repair|reconcile|retry|ensure|validate|set_v2|correct)")
LLM_MARKERS = re.compile(r"^_(request_v2|post_chat_completion|call_llm|request_)")

PHASES = [
    ("prep", "Input preparation", "Transcript clean-up before anything reads it."),
    ("pointers", "Data pointers (LLM extraction + repairs)", "The LLM extracts data pointers; code then repairs, re-asks and validates them. Speaker type and DPD bucket are fixed at the end of this phase."),
    ("llm", "Condition evaluation (LLM) + retries", "The LLM marks every condition; missing or contradicted rows are re-asked."),
    ("rules", "Deterministic rules", "Code checks and overrides condition rows. Order matters: a later rule can overwrite an earlier one."),
    ("score", "Result and score", "Rows are turned into the result tree and scored."),
]


class _Method:
    def __init__(self, file: str, cls: str, node: ast.FunctionDef, lines: list[str]):
        self.file, self.cls, self.node = file, cls, node
        start = node.lineno
        if node.decorator_list:
            start = min(d.lineno for d in node.decorator_list)
        self.start, self.end = start, node.end_lineno
        self.lines = lines[start - 1: node.end_lineno]
        self.doc = ast.get_docstring(node) or ""
        self.static = any(isinstance(d, ast.Name) and d.id in ("staticmethod", "classmethod") for d in node.decorator_list)
        self.calls = _self_calls(node)


def _self_calls(node: ast.AST) -> list[tuple[str, int]]:
    out = []
    for n in ast.walk(node):
        if isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and isinstance(n.func.value, ast.Name) and n.func.value.id == "self":
            out.append((n.func.attr, n.lineno))
    return sorted(out, key=lambda x: x[1])


def _class_methods(engine: Path, rel: str, cls: str) -> dict[str, _Method]:
    text = (engine / rel).read_text(encoding="utf-8")
    lines = text.split("\n")
    tree = ast.parse(text)
    for n in tree.body:
        if isinstance(n, ast.ClassDef) and n.name == cls:
            return {m.name: _Method(rel, cls, m, lines) for m in n.body if isinstance(m, ast.FunctionDef)}
    raise LookupError(f"class {cls} not found in {rel}")


class Engine:
    """Method lookup that follows V2 -> V1 like Python's MRO for these two classes."""

    def __init__(self, engine_dir: Path):
        self.dir = Path(engine_dir)
        self.v2 = _class_methods(self.dir, V2, V2_CLASS)
        self.v1 = _class_methods(self.dir, V1, V1_CLASS)
        self.v2_lines = (self.dir / V2).read_text(encoding="utf-8").split("\n")
        self._llm: dict[str, bool] = {}

    def method(self, name: str) -> _Method | None:
        return self.v2.get(name) or self.v1.get(name)

    def uses_llm(self, name: str, depth: int = 0, seen: set | None = None) -> bool:
        """True when the method (or one it calls, up to 4 levels) sends a request to the LLM."""
        if name in self._llm:
            return self._llm[name]
        seen = seen or set()
        if name in seen or depth > 4:
            return False
        seen.add(name)
        m = self.method(name)
        if m is None:
            return False
        hit = any(LLM_MARKERS.match(c) or self.uses_llm(c, depth + 1, seen) for c, _ in m.calls)
        if depth == 0:
            self._llm[name] = hit
        return hit


def _comment_above(lines: list[str], lineno: int) -> str:
    """The comment block right above a statement (source lines are 1-based)."""
    out, i = [], lineno - 2
    while i >= 0 and lines[i].strip().startswith("#"):
        out.append(lines[i].strip()[1:].strip())
        i -= 1
    return " ".join(reversed(out)).strip()


def _guards(entry: ast.FunctionDef, src: str) -> dict[int, list[str]]:
    """For each line inside the entry function, the if/else conditions that enclose it."""
    result: dict[int, list[str]] = {}

    def visit(stmts, conds):
        for s in stmts:
            for ln in range(s.lineno, (s.end_lineno or s.lineno) + 1):
                result.setdefault(ln, list(conds))
            if isinstance(s, ast.If):
                test = ast.get_source_segment(src, s.test) or "?"
                for ln in range(s.lineno, (s.end_lineno or s.lineno) + 1):
                    result.pop(ln, None)
                visit(s.body, conds + [f"if {test}"])
                visit(s.orelse, conds + [f"if not ({test})"])
                for ln in range(s.lineno, s.test.end_lineno + 1):
                    result.setdefault(ln, list(conds))
            elif isinstance(s, (ast.For, ast.While, ast.With, ast.Try)):
                for ln in range(s.lineno, (s.end_lineno or s.lineno) + 1):
                    result.pop(ln, None)
                head = []
                if isinstance(s, ast.For):
                    head = [f"for {ast.get_source_segment(src, s.target)} in {ast.get_source_segment(src, s.iter)}"]
                for ln in range(s.lineno, s.body[0].lineno):
                    result.setdefault(ln, list(conds))
                visit(s.body, conds + head)
                visit(getattr(s, "orelse", []) or [], conds)
                for h in getattr(s, "handlers", []) or []:
                    visit(h.body, conds + ["on exception"])
                visit(getattr(s, "finalbody", []) or [], conds)

    visit(entry.body, [])
    return result


def build(engine_dir: Path) -> dict:
    eng = Engine(engine_dir)
    entry = eng.v2.get(ENTRY)
    if entry is None:
        raise LookupError(f"{ENTRY} not found in {V2}")
    src = "\n".join(eng.v2_lines)
    guards = _guards(entry.node, src)

    calls = entry.calls
    first = lambda nm: next((ln for c, ln in calls if c == nm), None)
    marks = {
        "pointers": first("_request_v2_data_pointer_extraction"),
        "llm": first("_request_v2_condition_evaluation"),
        "rules": first("_apply_v2_mechanical_condition_reconciliation"),
        "score": first("_build_result_from_conditions"),
    }

    def phase_of(line: int) -> str:
        ph = "prep"
        for key in ("pointers", "llm", "rules", "score"):
            if marks[key] and line >= marks[key]:
                ph = key
        return ph

    steps, functions = [], {}

    def add_function(name: str) -> bool:
        if name in functions:
            return True
        m = eng.method(name)
        if m is None:
            return False
        functions[name] = {"file": m.file, "cls": m.cls, "start": m.start, "end": m.end, "lines": m.lines,
                           "doc": m.doc, "static": m.static}
        return True

    seen_count: dict[str, int] = {}
    for name, line in calls:
        if not add_function(name):
            continue
        seen_count[name] = seen_count.get(name, 0) + 1
        m = eng.method(name)
        children = []
        for c, cl in m.calls:
            if c != name and CHILD_RULE.match(c) and c not in children and eng.method(c) is not None and c != "_override_condition":
                children.append(c)
        for c in children:
            add_function(c)
        steps.append({
            "id": f"{name}#{seen_count[name]}",
            "name": name,
            "occurrence": seen_count[name],
            "callLine": line,
            "phase": phase_of(line),
            "guards": guards.get(line, []),
            "comment": _comment_above(eng.v2_lines, _statement_start(entry.node, line)),
            "plumbing": name in PLUMBING,
            "llm": eng.uses_llm(name),
            "overrides": any(c == "_override_condition" for c, _ in m.calls),
            "children": children,
        })
    for name in list(functions):
        functions[name]["llm"] = eng.uses_llm(name)
    add_function("_override_condition")
    return {
        "entry": {"file": V2, "fn": ENTRY, "start": entry.start, "end": entry.end},
        "phases": [{"key": k, "title": t, "about": a} for k, t, a in PHASES],
        "steps": steps,
        "functions": functions,
    }


def _statement_start(entry: ast.FunctionDef, call_line: int) -> int:
    """First line of the innermost statement containing the call (so a call inside
    `x = self.f(` picks up the comment above `x =`)."""
    best = call_line
    for n in ast.walk(entry):
        if isinstance(n, ast.stmt) and not isinstance(n, (ast.If, ast.For, ast.While, ast.With, ast.Try, ast.FunctionDef)):
            if n.lineno <= call_line <= (n.end_lineno or n.lineno):
                best = n.lineno
    return best


def traced_method_names(engine_dir: Path) -> list[str]:
    """Methods the tracer wraps: every non-plumbing step, their rule children, and the override hook."""
    m = build(engine_dir)
    names = []
    for s in m["steps"]:
        if not s["plumbing"]:
            names.append(s["name"])
            names.extend(s["children"])
    names.append("_override_condition")
    out, seen = [], set()
    for n in names:
        if n not in seen and not m["functions"].get(n, {}).get("static"):
            seen.add(n)
            out.append(n)
    return out


if __name__ == "__main__":
    import json
    import sys
    root = Path(sys.argv[1] if len(sys.argv) > 1 else Path(__file__).resolve().parents[3] / "mpokket-aiengine")
    m = build(root)
    for s in m["steps"]:
        flag = "P" if s["plumbing"] else ("L" if s["llm"] else ("O" if s["overrides"] else "-"))
        print(f"{s['phase']:8} {flag} {s['callLine']:5} {s['name']}  {' & '.join(s['guards'])[:60]}  kids={len(s['children'])}")
    size = len(json.dumps(m))
    print(f"steps={len(m['steps'])} functions={len(m['functions'])} json={size:,} bytes")
