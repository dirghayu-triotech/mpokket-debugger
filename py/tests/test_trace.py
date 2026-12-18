"""Tracer tests: the real engine pipeline, a fake LLM (no network, no key), through the ASGI app.

Run (cwd = mpokket-aiengine):  .venv/bin/python -m unittest discover -s ../local-dev/ai-engine-lab/py/tests -v
or from the lab:               npm run test:py
"""
import asyncio
import json
import os
import sys
import unittest
from pathlib import Path

sys.path.insert(0, os.getcwd())
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import qa_parameter_result as v1, qa_parameter_result_v2 as v2  # noqa: E402

SEEN_PAYLOADS = []


def fake_post(self, payload, phase):
    SEEN_PAYLOADS.append(phase)
    return "{}"


for mod in (v1, v2):
    for obj in list(vars(mod).values()):
        if isinstance(obj, type) and issubclass(obj, v1.QAParameterResultService) and "_post_chat_completion" in obj.__dict__:
            obj._post_chat_completion = fake_post
# With "{}" from every LLM phase all rows are fallbacks; these two would (correctly) refuse to score them.
v2.QAParameterResultV2Service._raise_for_unresolved_v2_condition_fallbacks = lambda self, *a, **k: None
v2.QAParameterResultV2Service._validate_v2_mandatory_datapointers = lambda self, *a, **k: None

import lab_trace_asgi as lt  # noqa: E402
from app.config import Settings  # noqa: E402
import pipeline_map  # noqa: E402

TRANSCRIPT = [
    {"role": "Agent", "time": "00:01", "text": "Good morning, I am calling from mPokket. Am I speaking with Rahul?"},
    {"role": "Customer", "time": "00:05", "text": "Yes, speaking."},
    {"role": "Agent", "time": "00:09", "text": "Your overdue amount is 2500 rupees and it is 5 days overdue."},
    {"role": "Customer", "time": "00:15", "text": "I will pay tomorrow."},
    {"role": "Agent", "time": "00:20", "text": "Thank you for your time, have a nice day."},
]
META = {"OverdueAmount": 2500, "OverdueDate": 5, "campaign": "SE_Collection_01_07", "Duration": 95}


async def asgi_post(path, body, headers):
    sent = []
    msgs = [{"type": "http.request", "body": json.dumps(body).encode(), "more_body": False}]

    async def receive():
        return msgs.pop(0) if msgs else {"type": "http.disconnect"}

    async def send(m):
        sent.append(m)

    scope = {"type": "http", "method": "POST", "path": path, "raw_path": path.encode(), "query_string": b"",
             "headers": [(b"content-type", b"application/json")] + headers, "client": ("127.0.0.1", 1), "server": ("127.0.0.1", 4013),
             "scheme": "http", "http_version": "1.1", "asgi": {"version": "3.0"}, "root_path": ""}
    await lt.app(scope, receive, send)
    status = next(m["status"] for m in sent if m["type"] == "http.response.start")
    body = b"".join(m.get("body", b"") for m in sent if m["type"] == "http.response.body")
    return status, json.loads(body or b"{}")


class PipelineMapTests(unittest.TestCase):
    def test_every_self_call_in_the_entry_function_is_a_step(self):
        m = pipeline_map.build(Path(os.getcwd()))
        self.assertGreater(len(m["steps"]), 60)
        names = [s["name"] for s in m["steps"]]
        for must in ("_resolve_overdue_bucket", "_apply_v2_mechanical_condition_reconciliation",
                     "_apply_v2_pass_by_default_from_taxonomy", "_apply_v2_short_high_dpd_negotiation_pass",
                     "_build_result_from_conditions"):
            self.assertIn(must, names)
        self.assertLess(names.index("_apply_v2_pass_by_default_from_taxonomy"), names.index("_apply_v2_short_high_dpd_negotiation_pass"))
        gates = next(s for s in m["steps"] if s["name"] == "_apply_v2_llm_first_eligibility_gates")
        self.assertEqual(gates["guards"], ["if llm_decides"])
        neg = next(s for s in m["steps"] if s["name"] == "_override_negotiation_conditions")
        self.assertEqual(neg["guards"], ["if not (llm_decides)"])
        for s in m["steps"]:
            f = m["functions"][s["name"]]
            self.assertTrue(f["lines"][0].lstrip().startswith(("def ", "@")), s["name"])


class TraceTests(unittest.TestCase):
    def run_traced(self):
        svc = v2.QAParameterResultV2Service(Settings())
        trace = lt.Trace()
        tok = lt._CURRENT.set(trace)
        try:
            ret = svc.generate_with_v2_artifacts(transcription=TRANSCRIPT, metadata=META)
        finally:
            lt._CURRENT.reset(tok)
        return ret, trace.to_json()

    def test_trace_records_steps_changes_overrides_and_llm_phases(self):
        (_, pointers, conditions), t = self.run_traced()
        root = t["entries"][0]
        self.assertEqual(root["name"], "generate_with_v2_artifacts")
        self.assertIsNone(root["error"])
        top = [e for e in t["entries"] if e["parent"] == root["i"]]
        self.assertGreater(len(top), 50)
        # final state equals what the engine returned
        self.assertEqual(t["final"]["conditions"], lt.flatten_conditions(conditions))
        self.assertEqual(t["final"]["overdueBucket"], "0-7")
        # a known rule changed a row, and its before/after are recorded
        pbd = next(e for e in top if e["name"] == "_apply_v2_pass_by_default_from_taxonomy")
        self.assertTrue(pbd["cond"]["diff"])
        row = pbd["cond"]["diff"][0]
        self.assertEqual((row["before"]["status"], row["after"]["status"]), ("FAIL", "PASS"))
        # overrides carry the rule chain
        ov = [o for e in t["entries"] for o in e["overrides"]]
        self.assertTrue(ov)
        self.assertTrue(all(o["by"] and o["status"] in ("PASS", "FAIL") for o in ov))
        greet = next(o for o in ov if o["condition"] == "Greeting")
        self.assertEqual(greet["by"], ["_apply_v2_opening_greeting_reconciliation"])
        # LLM calls: phase and time only
        calls = [c for e in t["entries"] for c in e["llmCalls"]]
        self.assertTrue(calls)
        self.assertTrue({c["phase"] for c in calls} <= set(SEEN_PAYLOADS))
        self.assertEqual(set(calls[0]), {"phase", "ms", "ok", "error", "thread"})
        # applying the diffs in order reproduces the final rows
        state = {}
        for e in top:
            for r in (e["cond"] or {}).get("diff", []):
                if r["key"] == "…":
                    continue
                if r["after"] is None:
                    state.pop(r["key"], None)
                else:
                    state[r["key"]] = r["after"]
        self.assertEqual({k: v["status"] for k, v in state.items()}, {k: v["status"] for k, v in t["final"]["conditions"].items()})

    def test_no_trace_without_the_context(self):
        svc = v2.QAParameterResultV2Service(Settings())
        before = len(lt._ACTIVE)
        svc.generate_with_v2_artifacts(transcription=TRANSCRIPT, metadata=META)
        self.assertEqual(len(lt._ACTIVE), before)

    def test_asgi_adds_trace_only_with_the_header(self):
        body = {"transcript": TRANSCRIPT, "customerDocument": META, "model": "gpt-4.1-mini", "force_refresh": True, "use_cache": False}
        st, plain = asyncio.run(asgi_post("/api/qa-parameter-result-v2", body, []))
        self.assertEqual(st, 200, plain)
        self.assertNotIn("_labTrace", plain)
        st, traced = asyncio.run(asgi_post("/api/qa-parameter-result-v2", body, [(b"x-lab-trace", b"1")]))
        self.assertEqual(st, 200, traced)
        self.assertIn("_labTrace", traced)
        self.assertEqual(traced["totalScore"], plain["totalScore"])
        self.assertGreater(len(traced["_labTrace"]["entries"]), 50)
        names = {e["name"] for e in traced["_labTrace"]["entries"] if e["kind"] == "root"}
        self.assertIn("generate_with_v2_artifacts", names)


if __name__ == "__main__":
    unittest.main()
