"""Run the real engine pipeline through the tracer with a fake LLM (no network, no key).

Usage (cwd = mpokket-aiengine):  .venv/bin/python <lab>/py/tests/fake_engine_run.py
The fake LLM answers every phase with "{}" so the deterministic layer runs on fallback rows.
Prints one JSON line with the trace summary.
"""
import json, os, sys
from pathlib import Path
sys.path.insert(0, os.getcwd()); sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app import qa_parameter_result as v1, qa_parameter_result_v2 as v2  # noqa: E402

def fake_post(self, payload, phase):
    return "{}"
for mod in (v1, v2):
    for obj in list(vars(mod).values()):
        if isinstance(obj, type) and issubclass(obj, v1.QAParameterResultService) and "_post_chat_completion" in obj.__dict__:
            obj._post_chat_completion = fake_post
v2.QAParameterResultV2Service._raise_for_unresolved_v2_condition_fallbacks = lambda self, *a, **k: None
v2.QAParameterResultV2Service._validate_v2_mandatory_datapointers = lambda self, *a, **k: None

import lab_trace_asgi as lt  # noqa: E402  (installs the wrappers)
from app.config import Settings  # noqa: E402

svc = v2.QAParameterResultV2Service(Settings())
transcript = [
    {"role": "Agent", "time": "00:01", "text": "Good morning, I am calling from mPokket. Am I speaking with Rahul?"},
    {"role": "Customer", "time": "00:05", "text": "Yes, speaking."},
    {"role": "Agent", "time": "00:09", "text": "Your overdue amount is 2500 rupees and it is 5 days overdue."},
    {"role": "Customer", "time": "00:15", "text": "I will pay tomorrow."},
    {"role": "Agent", "time": "00:20", "text": "Thank you for your time, have a nice day."},
]
meta = {"OverdueAmount": 2500, "OverdueDate": 5, "campaign": "SE_Collection_01_07", "Campaign": "SE_Collection_01_07", "Duration": 95}
trace = lt.Trace(); tok = lt._CURRENT.set(trace)
err = None
try:
    svc.generate_with_v2_artifacts(transcription=transcript, metadata=meta)
except Exception as e:  # report and still print the trace
    err = f"{type(e).__name__}: {e}"[:300]
lt._CURRENT.reset(tok)
t = trace.to_json()
top = [e for e in t["entries"] if e["depth"] == 1]
changed = [e["name"] for e in top if (e["cond"] and e["cond"]["diff"]) or (e["ptr"] and e["ptr"]["diff"])]
print(json.dumps({"error": err, "install": lt.INSTALL_INFO, "entries": len(t["entries"]), "top": len(top),
                  "llmCalls": sum(len(e["llmCalls"]) for e in t["entries"]),
                  "overrides": sum(len(e["overrides"]) for e in t["entries"]),
                  "changed": changed, "finalRows": len((t["final"] or {}).get("conditions") or {}),
                  "bucket": (t["final"] or {}).get("overdueBucket"), "speaker": (t["final"] or {}).get("speakerType")}))
if "-v" in sys.argv:
    json.dump(t, open(sys.argv[-1], "w"), indent=1, default=str)
