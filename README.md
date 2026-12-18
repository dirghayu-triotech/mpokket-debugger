# AI Engine Lab (local only)

A personal debugging tool. One page, three tabs:

1. **Condition validator**: load a call by ID from MongoDB (or paste a conversation and CRM JSON), run the AI engine with your own model and key, and see every condition. With tracing on, each condition shows which engine step set it.
2. **DPD bucket logic**: the engine's bucket code, step by step, with an interactive simulator. "Fill from last traced run" checks the simulator against the bucket the engine actually resolved.
3. **Engine pipeline**: every step of `generate_with_v2_artifacts` in order (94 calls), with exact code, `if` conditions and comments. After a traced run, each step shows whether it ran, what it changed (condition rows, data pointers), its `_override_condition` calls and LLM calls. "Why did a condition end up PASS or FAIL?" gives one row's full history.
4. **Prompt evaluation**: for one real call, checks whether each line of each prompt was executed correctly. Findings include missing points and suspected faulty prompts. It also checks QA disagreements: QA enters the tag it expects and why, and the judge checks whether the prompt supports it.
5. **QA reference rules** (`#ref`): the QA team's rules for speaker type, overdue buckets (benefits, consequences, links), objections with expected rebuttals, and dispositions. Includes a speaker-type helper, a DPD bucket explorer with a link matrix, and searchable objections and dispositions.

It does not change any Convoze repo and does not commit anything.

## Run

```bash
cd local-dev/ai-engine-lab
npm install          # first time only
npm run build        # rebuild the page after engine or template changes
npm start            # http://127.0.0.1:4010/   (#pe opens Prompt evaluation)
npm test             # Node tests; they start their own temporary mongod
npm run test:py      # tracer tests: the real engine pipeline with a fake LLM (no key, no network)
```

Settings are in `.env` (see `.env.example`).

## Tracing (how the Engine pipeline tab gets its data)

The engine source is not changed. Runs from this page go to a private engine on `LAB_ENGINE_PORT`, started as `py/lab_trace_asgi.py`. It imports the engine's own app and, at start-up, wraps the methods that `generate_with_v2_artifacts` calls (the list comes from `py/pipeline_map.py`, which parses the source). A wrapper records only when the request has `x-lab-trace: 1`, and then records step timing, before/after condition rows and data pointers, and each override. For LLM calls it records only the phase name and time, never the prompt. The trace comes back as `_labTrace` in the response; the page removes it before showing the result. Rebuild the page (`npm run build`) after engine changes so the step map matches.

## Prompt evaluation

1. Paste a MongoDB URL and click **Connect**.
   - The server reads the user's privileges with `connectionStatus` and `showPrivileges`. It accepts only the actions of the built-in `read` role.
   - The URL is kept only in server memory. It is never logged or stored, and it is cleared from the field.
   - Connections close on Disconnect, on page close, or after 30 minutes idle.
2. Paste a call ID: a transcription `_id`, call-adherence `_id`, `callUuid` or recording file name. Check the preview.
3. Choose a saved model as the judge (Condition validator tab, **+ Add model**). Then click **Run evaluation**.

### QA disagreements (tagging result vs. what QA expects)

After the preview loads, the **Tagging result and QA disagreements** panel lists the stored speaker type and every condition's PASS / FAIL. Click **QA disagrees** on a tag, choose the value QA expects (for example THIRD PERSON (UNRELATED) → THIRD PERSON (RELATED), or FAIL → PASS) and write the reason. **Check against the prompts** makes one judge call per tag. Each call answers two separate questions:

1. Does the transcript support the QA reason? The quotes are checked against the transcript by code.
2. Applied as written, what does the prompt give for this call? The judge names the deciding prompt lines.

The outcome is worked out in code:
- **Prompt satisfied**: the prompt already gives the QA value, so the AI did not follow it (model error).
- **Prompt not satisfied**: the QA reason holds, but the prompt gives another value, is ambiguous, or does not cover the case. A rewrite is suggested for review.
- **QA reason not supported**: the transcript does not back the reason.
- **Cannot verify**: a quote was not found in the call.

Where the prompt lines come from:
- **Speaker type:** the database's `qaglobalrules.speakerClassification`, plus the fixed customer-type instructions in the engine code. Those are read from `qa_parameter_result_v2.py` and are not editable from the database.
- **A condition:** the prompt variant that was used for the stored speaker type. If you also disagree with the speaker type, the variant for the QA speaker type is shown to the judge as well.

The Condition validator's **Load a call** panel has a shortcut button that opens this panel for the loaded call.

Results are appended to `data/runs.jsonl`. This file holds transcript quotes, so keep it local. Open a past run with `#pe/run/<runId>`.

### QA reference rules

`lib/prompt-eval/reference-rules.js` holds the QA team's rules. Both judges (line-by-line evaluation and QA disagreements) get them in the system prompt as the standard for the correct tag. If a prompt disagrees with a rule, or misses one the call needs, the prompt is reported as a prompt fault or missing point. The database's `qaglobalrules` is still sent as data, because it shows what the engine was given. The **QA reference rules** tab reads the same object from `/pe/reference-rules`. Restart the server after editing the file.

### Transcript vs QA reference rules

After the preview loads, **Check against the QA reference rules** checks the same call (transcript and CRM) against the reference rules alone, with no prompts, in one judge call. The judge does not see the stored AI result or tags.
- **Speaker type:** what the rules give, compared with the stored speaker type.
- **Overdue bucket:** taken from CRM `OverdueDate` in code (same bands as the engine) and compared with the bucket the engine recorded. For each benefit, consequence and link, the judge says whether the agent said it. Coverage = (Said + 0.5 × Partly) ÷ required items with verified evidence. "When required" and "optional" items are shown but not counted. If the rules give THIRD PERSON (UNRELATED), the bucket items do not apply.
- **Objections:** each objection the customer raised, and whether the agent gave one of the expected rebuttal actions.
- **Disposition:** what the rules give, compared with the agent's tag (`customerDocument.Tagging`) and the AI's tag (`ai_tagging_candidate`).

Every quote is checked against the transcript. An item with an unfound quote is marked "cannot verify" and is not counted. Results go to `data/runs.jsonl` (kind `rule-check`).

### Local mongod without authentication

Your local mongod has no access control, so read-only access cannot be verified. `PE_ALLOW_NOAUTH_LOCALHOST=1` in `.env` allows it for loopback hosts only, and the page shows "Unverified (local)". Set it to `0` to apply the strict rule everywhere.

Any non-local host must be listed in `PE_ALLOWED_HOSTS` and must pass the privilege check.

### How a line is judged

- Prompts are split into numbered lines in code. Every character is either an instruction or context (an example or heading).
- The judge reports two separate things: what the agent did, and how the AI result applied the line. The status is derived in code from these two, so a correct FAIL for an agent's mistake counts as **SATISFIED**.
- Each evidence quote, CRM field or AI-result quote is checked against the source. If it is not found, the line becomes **CANNOT_VERIFY**.
- Scores are computed in code: (SATISFIED + 0.5 × PARTIAL) / (SATISFIED + PARTIAL + NOT_SATISFIED).
- Stored results do not record which prompt variant was used. The variant is taken from the speaker type in `reason_notes`. Prompts edited after the result was produced are flagged.
