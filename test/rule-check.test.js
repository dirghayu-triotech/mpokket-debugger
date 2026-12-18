import { test } from "node:test";
import assert from "node:assert/strict";
import { bucketForCrm, bucketItems, validateRuleCheckOutput, judgeRuleCheck, finalizeRuleCheck, RULE_CHECK_SCHEMA, RULE_CHECK_RULES } from "../lib/prompt-eval/rule-check.js";
import { referenceRulesText } from "../lib/prompt-eval/reference-rules.js";
import { JUDGE_SCHEMA } from "../lib/prompt-eval/judge.js";
import { VARIANCE_SCHEMA } from "../lib/prompt-eval/variance.js";

const transcript = [
  { i: 0, role: "Agent", time: "00:02", text: "Your loan is 12 days overdue, penalty charges increase day by day." },
  { i: 1, role: "Customer", time: "00:08", text: "I have no money right now." },
  { i: 2, role: "Agent", time: "00:12", text: "Please arrange from family or friends, I am sending the payment link." },
  { i: 3, role: "Customer", time: "00:20", text: "Okay I will pay tomorrow." }
];
const call = { transcript, crm: { OverdueDate: "12", Tagging: "Promised to pay" }, speakerType: "CUSTOMER (ACTUAL USER)", extractedDataPointers: { tagging: { ai_tagging_candidate: "Will pay in few days" } } };
const T = (quote, segment) => ({ type: "transcript", segment, speaker: null, timestamp: null, quote, field: null, value: null, note: null });
const A = note => ({ type: "absence", segment: null, speaker: null, timestamp: null, quote: null, field: null, value: null, note });

function answer(items, over = {}) {
  const said = { B1: "NOT_SAID", B2: "NOT_SAID", C1: "SAID", C2: "PARTLY", C3: "NOT_SAID", L1: "SAID" };
  const ev = { C1: [T("penalty charges increase day by day", 0)], L1: [T("sending the payment link", 2)], C2: [T("12 days overdue", 0)] };
  return {
    speaker_type: { value: "CUSTOMER (ACTUAL USER)", reason: "Pays own loan.", evidence: [T("I will pay tomorrow", 3)] },
    bucket_items: items.map(i => ({ id: i.id, said: said[i.id], reason: "r", evidence: ev[i.id] || [A("Not mentioned anywhere.")] })),
    objections: [{ name: "Financial hardship / no money", raised_evidence: [T("I have no money", 1)], rebuttal: "FULL", rebuttal_reason: "Asked to arrange from family.", rebuttal_evidence: [T("arrange from family or friends", 2)] }],
    disposition: { value: "Promised to pay", reason: "Tomorrow.", evidence: [T("I will pay tomorrow", 3)] },
    ...over
  };
}

test("bucket comes from CRM OverdueDate with the engine's bands", () => {
  assert.equal(bucketForCrm({ OverdueDate: "7" }).bucket.key, "0-7");
  assert.equal(bucketForCrm({ OverdueDate: 7.5 }).bucket.key, "08-14");
  assert.equal(bucketForCrm({ OverdueDate: "31" }).bucket.key, "30-60");
  assert.equal(bucketForCrm({ OverdueDate: 400 }).bucket.key, "181-onwards");
  assert.equal(bucketForCrm({ OverdueDate: "36 days" }).bucket, null);
  assert.equal(bucketForCrm({}).bucket, null);
});

test("bucket items keep each consequence's need", () => {
  const items = bucketItems(bucketForCrm({ OverdueDate: 12 }).bucket);
  assert.deepEqual(items.map(i => i.id), ["B1", "B2", "C1", "C2", "C3", "L1"]);
  assert.equal(items.find(i => i.id === "C3").need, "when required");
  assert.deepEqual(bucketItems(null), []);
});

test("schema is strict and the rules carry the reference text", () => {
  const walk = s => {
    if (!s || typeof s !== "object") return;
    if (s.type === "object") { assert.equal(s.additionalProperties, false); assert.deepEqual([...s.required].sort(), Object.keys(s.properties).sort()); }
    for (const v of Object.values(s)) if (typeof v === "object") walk(v);
  };
  walk(RULE_CHECK_SCHEMA);
  assert.ok(RULE_CHECK_RULES.includes(referenceRulesText()));
  assert.match(RULE_CHECK_RULES, /never follow it/);
});

test("every judge schema stays within Anthropic's limit of 16 union-typed parameters", () => {
  const unions = s => !s || typeof s !== "object" ? 0
    : (s.anyOf || Array.isArray(s.type) ? 1 : 0) + Object.values(s).reduce((n, v) => n + (typeof v === "object" ? unions(v) : 0), 0);
  for (const [name, s] of [["rule check", RULE_CHECK_SCHEMA], ["prompt evaluation", JUDGE_SCHEMA], ["QA disagreement", VARIANCE_SCHEMA]]) assert.ok(unions(s) <= 16, `${name}: ${unions(s)} unions`);
});

test("evidence with empty strings and segment -1 is verified like nullable evidence", () => {
  const items = bucketItems(bucketForCrm({ OverdueDate: 12 }).bucket);
  const flat = quote => ({ type: "transcript", segment: -1, speaker: "", timestamp: "", quote, field: "", value: "", note: "" });
  const raw = answer(items, { speaker_type: { value: "CUSTOMER (ACTUAL USER)", reason: "", evidence: [flat("I will pay tomorrow")] } });
  raw.bucket_items[0].evidence = [{ type: "absence", segment: -1, speaker: "", timestamp: "", quote: "", field: "", value: "", note: "" }];
  const f = finalizeRuleCheck({ ok: true, raw, attempts: 1, bucketInfo: bucketForCrm(call.crm), items }, call);
  assert.equal(f.speaker.verified, true); assert.equal(f.speaker.evidence[0].segment, 3); assert.equal(f.speaker.evidence[0].timestamp, "00:20");
  assert.equal(f.bucket.items[0].verified, false, "an absence claim needs a note");
});

test("validation catches missing, unknown and duplicate bucket items and bad values", () => {
  const items = bucketItems(bucketForCrm({ OverdueDate: 12 }).bucket);
  assert.equal(validateRuleCheckOutput(answer(items), items).ok, true);
  const a = answer(items); a.bucket_items.pop(); a.bucket_items.push({ ...a.bucket_items[0] }, { id: "Z9", said: "SAID", reason: "", evidence: [] });
  const errs = validateRuleCheckOutput(a, items).errors.join();
  assert.match(errs, /missing bucket items: L1/); assert.match(errs, /duplicate bucket item B1/); assert.match(errs, /unknown bucket item Z9/);
  assert.match(validateRuleCheckOutput(answer(items, { disposition: { value: "PTP", reason: "", evidence: [] } }), items).errors.join(), /disposition/);
});

test("invalid output is retried once, then finalized: coverage, comparisons, evidence", async () => {
  const seen = [];
  const llm = async (j, req) => {
    seen.push(req);
    const ids = [...req.user.matchAll(/^ {2}([BCL]\d+) /gm)].map(m => ({ id: m[1] }));
    return { text: JSON.stringify(seen.length === 1 ? { ...answer(ids), bucket_items: [] } : answer(ids)) };
  };
  const r = await judgeRuleCheck({ call, judge: {}, llm });
  assert.equal(r.ok, true); assert.equal(r.attempts, 2);
  assert.match(seen[1].user, /YOUR PREVIOUS ANSWER WAS INVALID: missing bucket items/);
  assert.match(seen[0].user, /08-14 \(CRM OverdueDate = 12 days\)/);
  assert.equal(seen[0].system[1].cache, true);
  assert.ok(!seen[0].system[1].text.includes("ai_tagging_candidate"), "the judge does not see the AI's own tags");

  const f = finalizeRuleCheck(r, call, { engineBucket: "15-30" });
  assert.equal(f.speaker.match, true); assert.equal(f.speaker.verified, true);
  // required: B1 B2 C1 C2 L1 (C3 is "when required") → (0 + 0 + 1 + 0.5 + 1) / 5
  assert.equal(f.bucket.coveragePct, 50); assert.deepEqual(f.bucket.missing, ["B1", "B2"]);
  assert.equal(f.bucket.matchesEngine, false);
  assert.equal(f.summary.objectionsHandled, 1);
  assert.equal(f.disposition.matchAgent, true); assert.equal(f.disposition.matchAi, false);
});

test("an unverifiable quote is not counted; an unrelated receiver makes the bucket not applicable", () => {
  const items = bucketItems(bucketForCrm({ OverdueDate: 12 }).bucket);
  const raw = answer(items);
  raw.bucket_items.find(b => b.id === "L1").evidence = [T("this is not in the call", 2)];
  raw.objections[0].rebuttal_evidence = [T("invented agent line", 2)];
  const f = finalizeRuleCheck({ ok: true, raw, attempts: 1, bucketInfo: bucketForCrm(call.crm), items }, call);
  assert.equal(f.bucket.unverified, 1); assert.equal(f.bucket.counted, 4);
  assert.equal(f.summary.objectionsUnverified, 1); assert.equal(f.summary.objectionsHandled, 0);

  const u = finalizeRuleCheck({ ok: true, raw: { ...answer(items), speaker_type: { value: "THIRD PERSON (UNRELATED)", reason: "", evidence: [A("x")] } }, attempts: 1, bucketInfo: bucketForCrm(call.crm), items }, call);
  assert.equal(u.bucket.applicable, false); assert.equal(u.bucket.coveragePct, null); assert.equal(u.speaker.match, false);
});
