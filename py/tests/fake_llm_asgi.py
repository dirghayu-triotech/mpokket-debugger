"""The traced engine app with a fake LLM that answers "{}" to every phase. For UI demos and tests only.

    cd mpokket-aiengine && .venv/bin/uvicorn fake_llm_asgi:app --app-dir ../local-dev/ai-engine-lab/py/tests --port 4014
"""
import os
import sys
from pathlib import Path

sys.path.insert(0, os.getcwd())
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app import qa_parameter_result as v1, qa_parameter_result_v2 as v2  # noqa: E402

for mod in (v1, v2):
    for obj in list(vars(mod).values()):
        if isinstance(obj, type) and issubclass(obj, v1.QAParameterResultService) and "_post_chat_completion" in obj.__dict__:
            obj._post_chat_completion = lambda self, payload, phase: "{}"
v2.QAParameterResultV2Service._raise_for_unresolved_v2_condition_fallbacks = lambda self, *a, **k: None
v2.QAParameterResultV2Service._validate_v2_mandatory_datapointers = lambda self, *a, **k: None

from lab_trace_asgi import app  # noqa: E402,F401
