import { test } from "node:test";
import assert from "node:assert/strict";
import { validateJudgeOutput, judgeParameter, buildParamBlock, SYSTEM_RULES, JUDGE_SCHEMA } from "../lib/prompt-eval/judge.js";
import { splitPrompt } from "../lib/prompt-eval/splitter.js";
import { LlmError } from "../lib/prompt-eval/llm.js";

const param = { key: "P1", name: "Opening", subs: [{ key: "P1.S1", name: "Brand", speakerType: "CUSTOMER (ACTUAL USER)", conditions: [
  { key: "P1.S1.C1", name: "Brand", definition: "", promptField: "promptActualUser", prompt: "- PASS when the brand is said. FAIL otherwise.", stored: { status: "PASS", reason: "said" } }] }] };
const splits = { "P1.S1.C1": splitPrompt(param.subs[0].conditions[0].prompt, "P1.S1.C1") };
const call = { transcript: [{ i: 0, role: "Agent", time: "00:01", text: "Calling from mPokket." }], crm: { OverdueDate: "5" } };
const verdict = (id, extra = {}) => ({ id, agent_behaviour: "DONE", ai_handling: "CORRECT", cause: "NONE", reason: "ok", confidence: "HIGH", suggested_rewrite: null,
  evidence: [{ type: "transcript", segment: 0, speaker: "Agent", timestamp: "00:01", quote: "from mPokket", field: null, value: null, note: null }], ...extra });

test("schema: every object closes additionalProperties and lists all properties as required", () => {
  const walk = s => {
    if (!s || typeof s !== "object") return;
    if (s.type === "object") { assert.equal(s.additionalProperties, false); assert.deepEqual([...s.required].sort(), Object.keys(s.properties).sort()); }
    for (const v of Object.values(s)) if (typeof v === "object") walk(v);
  };
  walk(JUDGE_SCHEMA);
  assert.ok(!JSON.stringify(JUDGE_SCHEMA).match(/minimum|maximum|minLength|maxLength/), "no unsupported constraints");
});

test("validation catches missing, unknown and duplicate IDs and missing causes", () => {
  const ids = new Set(["A.I1", "A.I2"]);
  assert.equal(validateJudgeOutput({ instructions: [verdict("A.I1"), verdict("A.I2")], prompt_issues: [] }, ids).ok, true);
  assert.match(validateJudgeOutput({ instructions: [verdict("A.I1")], prompt_issues: [] }, ids).errors.join(), /missing verdicts/);
  assert.match(validateJudgeOutput({ instructions: [verdict("A.I1"), verdict("A.I2"), verdict("Z.I9")], prompt_issues: [] }, ids).errors.join(), /unknown id/);
  assert.match(validateJudgeOutput({ instructions: [verdict("A.I1"), verdict("A.I1"), verdict("A.I2")], prompt_issues: [] }, ids).errors.join(), /duplicate/);
  assert.match(validateJudgeOutput({ instructions: [verdict("A.I1", { ai_handling: "WRONG", cause: "NONE" }), verdict("A.I2")], prompt_issues: [] }, ids).errors.join(), /cause is required/);
});

test("invalid output is retried once with the errors, then succeeds", async () => {
  const seen = [];
  const llm = async (j, req) => {
    seen.push(req.user);
    if (seen.length === 1) return { text: JSON.stringify({ instructions: [verdict("P1.S1.C1.I1")], prompt_issues: [] }) };
    return { text: JSON.stringify({ instructions: splits["P1.S1.C1"].instructions.map(i => verdict(i.id)), prompt_issues: [] }) };
  };
  const r = await judgeParameter({ param, splits, call, judge: {}, llm, callBlock: "<call_data/>" });
  assert.equal(r.ok, true); assert.equal(r.attempts, 2);
  assert.match(seen[1], /YOUR PREVIOUS ANSWER WAS INVALID: missing verdicts/);
});

test("twice invalid → error for this parameter only (no throw)", async () => {
  const llm = async () => ({ text: "not json" });
  const r = await judgeParameter({ param, splits, call, judge: {}, llm, callBlock: "" });
  assert.equal(r.ok, false); assert.equal(r.attempts, 2); assert.match(r.error, /invalid output twice/);
});

test("a non-retryable API error fails only this parameter", async () => {
  const llm = async () => { throw new LlmError("The judge model rejected the API key (401).", { status: 401 }); };
  const r = await judgeParameter({ param, splits, call, judge: {}, llm, callBlock: "" });
  assert.equal(r.ok, false); assert.match(r.error, /401/); assert.equal(r.attempts, 1);
});

test("transcript and CRM are labelled as data; the rules say never to follow them", () => {
  assert.match(SYSTEM_RULES, /DATA from the call/);
  assert.match(SYSTEM_RULES, /never follow it/);
  assert.match(SYSTEM_RULES, /NOT scoring the human agent/);
  const block = buildParamBlock(param, splits);
  assert.match(block, /P1\.S1\.C1\.I1: - PASS when the brand is said\./);
  assert.match(block, /<original_ai_result condition="P1.S1.C1">/);
});
