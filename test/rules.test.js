import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { deriveStatus, verifyEvidence, finalizeFinding, score } from "../lib/prompt-eval/rules.js";

const transcript = [
  { i: 0, role: "Agent", time: "00:02", text: "Hello, I am calling from mPokket regarding your loan." },
  { i: 1, role: "Customer", time: "00:06", text: "Yes, tell me." },
  { i: 2, role: "Agent", time: "00:10", text: "Your overdue amount is 2500 rupees and it is 12 days overdue." }
];
const crm = { OverdueAmount: "2500", OverdueDate: "12", nested: { a: { b: "x" } } };
const ctx = { transcript, crm, aiResultText: JSON.stringify({ status: "FAIL", reason: "No greeting given" }) };

describe("agent failure vs prompt failure", () => {
  test("agent skipped the greeting and the AI correctly failed it → SATISFIED", () => {
    assert.equal(deriveStatus("NOT_DONE", "CORRECT"), "SATISFIED");
  });
  test("agent did it and the AI correctly passed it → SATISFIED", () => assert.equal(deriveStatus("DONE", "CORRECT"), "SATISFIED"));
  test("agent did it but the AI failed it → NOT_SATISFIED", () => assert.equal(deriveStatus("DONE", "WRONG"), "NOT_SATISFIED"));
  test("agent skipped it but the AI passed it → NOT_SATISFIED", () => assert.equal(deriveStatus("NOT_DONE", "WRONG"), "NOT_SATISFIED"));
  test("AI ignored the line → NOT_SATISFIED", () => assert.equal(deriveStatus("DONE", "IGNORED"), "NOT_SATISFIED"));
  test("situation never arose, AI treated it as not applicable → NOT_APPLICABLE", () => assert.equal(deriveStatus("NOT_OCCURRED", "CORRECT"), "NOT_APPLICABLE"));
  test("situation never arose but the AI applied it anyway → NOT_SATISFIED", () => assert.equal(deriveStatus("NOT_OCCURRED", "WRONG"), "NOT_SATISFIED"));
  test("AI handling unclear → CANNOT_VERIFY", () => assert.equal(deriveStatus("DONE", "UNCLEAR"), "CANNOT_VERIFY"));
  test("partial AI handling → PARTIAL", () => assert.equal(deriveStatus("PARTIAL", "PARTIAL"), "PARTIAL"));
  test("the agent's own failure never lowers the status on its own", () => {
    for (const agent of ["DONE", "NOT_DONE", "PARTIAL"]) assert.equal(deriveStatus(agent, "CORRECT"), "SATISFIED");
  });
  test("a full finding: agent failed + AI correct stays SATISFIED with no cause", () => {
    const f = finalizeFinding({ id: "P1.S1.C1.I1", agent_behaviour: "NOT_DONE", ai_handling: "CORRECT", cause: "MODEL_ERROR", reason: "AI failed the missing greeting, as the prompt says.",
      evidence: [{ type: "absence", note: "No greeting in segments 0-2." }], confidence: "HIGH", suggested_rewrite: null }, ctx);
    assert.equal(f.status, "SATISFIED");
    assert.equal(f.cause, null);
  });
});

describe("evidence verification", () => {
  test("exact transcript quote is verified", () => {
    const e = verifyEvidence({ type: "transcript", segment: 0, speaker: "Agent", timestamp: "00:02", quote: "calling from mPokket" }, ctx);
    assert.equal(e.verified, true);
  });
  test("case, curly quotes and spacing differences are tolerated", () => {
    assert.equal(verifyEvidence({ type: "transcript", segment: 2, quote: "“Your  overdue AMOUNT is 2500”" }, ctx).verified, true);
  });
  test("an invented quote is not verified", () => {
    const e = verifyEvidence({ type: "transcript", segment: 0, quote: "Good morning sir, namaste" }, ctx);
    assert.equal(e.verified, false);
    assert.match(e.check, /not found/);
  });
  test("a wrong segment number is corrected from the source", () => {
    const e = verifyEvidence({ type: "transcript", segment: 1, speaker: "Customer", timestamp: "00:06", quote: "12 days overdue" }, ctx);
    assert.equal(e.verified, true);
    assert.equal(e.segment, 2); assert.equal(e.speaker, "Agent"); assert.equal(e.timestamp, "00:10");
    assert.match(e.check, /segment corrected/);
  });
  test("CRM field and value must exist", () => {
    assert.equal(verifyEvidence({ type: "crm", field: "OverdueDate", value: "12" }, ctx).verified, true);
    assert.equal(verifyEvidence({ type: "crm", field: "nested.a.b", value: "x" }, ctx).verified, true);
    assert.equal(verifyEvidence({ type: "crm", field: "OverdueDate", value: "45" }, ctx).verified, false);
    assert.equal(verifyEvidence({ type: "crm", field: "NoSuchField", value: "1" }, ctx).verified, false);
  });
  test("AI-result quote must be in the stored result", () => {
    assert.equal(verifyEvidence({ type: "ai_result", quote: "No greeting given" }, ctx).verified, true);
    assert.equal(verifyEvidence({ type: "ai_result", quote: "Greeting was perfect" }, ctx).verified, false);
  });
  test("absence must be stated explicitly", () => {
    assert.equal(verifyEvidence({ type: "absence", note: "No discount offer anywhere in the call." }, ctx).verified, true);
    assert.equal(verifyEvidence({ type: "absence", note: "" }, ctx).verified, false);
  });
  test("a finding with unverifiable evidence becomes CANNOT_VERIFY and keeps the judge's view", () => {
    const f = finalizeFinding({ id: "X.I1", agent_behaviour: "DONE", ai_handling: "WRONG", cause: "MODEL_ERROR", reason: "r",
      evidence: [{ type: "transcript", segment: 0, quote: "this text is not in the call" }], confidence: "HIGH", suggested_rewrite: null }, ctx);
    assert.equal(f.status, "CANNOT_VERIFY");
    assert.equal(f.judgedStatus, "NOT_SATISFIED");
    assert.match(f.reason, /Evidence not found in source/);
  });
  test("a finding with no evidence becomes CANNOT_VERIFY", () => {
    const f = finalizeFinding({ id: "X.I1", agent_behaviour: "DONE", ai_handling: "CORRECT", cause: "NONE", reason: "r", evidence: [], confidence: "LOW", suggested_rewrite: null }, ctx);
    assert.equal(f.status, "CANNOT_VERIFY");
  });
});

describe("score", () => {
  const F = (status, cause = null) => ({ status, cause });
  test("(SATISFIED + 0.5 × PARTIAL) / (SATISFIED + PARTIAL + NOT_SATISFIED), N/A and CANNOT_VERIFY excluded", () => {
    const s = score([F("SATISFIED"), F("SATISFIED"), F("SATISFIED"), F("PARTIAL", "PROMPT_FAULT"), F("NOT_SATISFIED", "MODEL_ERROR"),
      F("NOT_APPLICABLE"), F("NOT_APPLICABLE"), F("CANNOT_VERIFY")]);
    assert.equal(s.counted, 5);
    assert.equal(s.executionPct, 70);            // (3 + 0.5) / 5
    assert.deepEqual(s.excluded, { NOT_APPLICABLE: 2, CANNOT_VERIFY: 1 });
    assert.equal(s.byCause.PROMPT_FAULT, 1); assert.equal(s.byCause.MODEL_ERROR, 1);
    assert.equal(s.total, 8);
  });
  test("rounds to one decimal", () => assert.equal(score([F("SATISFIED"), F("SATISFIED"), F("NOT_SATISFIED", "DATA_ISSUE")]).executionPct, 66.7));
  test("no countable lines → null, not 0 or 100", () => assert.equal(score([F("NOT_APPLICABLE"), F("CANNOT_VERIFY")]).executionPct, null));
  test("all partial → 50%", () => assert.equal(score([F("PARTIAL", "PROMPT_FAULT"), F("PARTIAL", "MISSING_POINT")]).executionPct, 50));
  test("missing causes are counted, not hidden", () => assert.equal(score([F("NOT_SATISFIED")]).causeMissing, 1));
});
