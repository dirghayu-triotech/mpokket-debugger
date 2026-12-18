import { test } from "node:test";
import assert from "node:assert/strict";
import { REFERENCE_RULES, referenceRulesText } from "../lib/prompt-eval/reference-rules.js";
import { SYSTEM_RULES } from "../lib/prompt-eval/judge.js";
import { VARIANCE_RULES, SPEAKER_TYPES } from "../lib/prompt-eval/variance.js";

test("speaker types match the engine's three values", () => {
  assert.deepEqual(REFERENCE_RULES.speakerTypes.map(s => s.key).sort(), [...SPEAKER_TYPES].sort());
});

test("buckets are contiguous whole-day bands from 0 with an open last band", () => {
  const b = REFERENCE_RULES.buckets;
  assert.equal(b[0].minDays, 0);
  for (let i = 1; i < b.length; i++) assert.equal(b[i].minDays, b[i - 1].maxDays + 1, b[i].key);
  assert.equal(b.at(-1).maxDays, null);
});

test("sheet review notes are applied", () => {
  const by = Object.fromEntries(REFERENCE_RULES.buckets.map(b => [b.key, b]));
  assert.deepEqual(by["0-7"].links, [], "0-7 needs no payment link");
  assert.ok(!by["08-14"].consequences.some(c => /credit limit/i.test(c.text)), "08-14 has no credit-limit decrease");
  assert.equal(by["15-30"].consequences.find(c => /credit limit/i.test(c.text)).need, "optional");
  assert.ok(!REFERENCE_RULES.objections.some(o => /video/i.test(o.rebuttal)), "no 'video' in rebuttals");
});

test("both judges get every rule, as instructions rather than call data", () => {
  const text = referenceRulesText();
  for (const rules of [SYSTEM_RULES, VARIANCE_RULES]) {
    assert.ok(rules.includes(text));
    assert.match(rules, /not call data/);
  }
  for (const n of [...REFERENCE_RULES.objections, ...REFERENCE_RULES.dispositions].map(x => x.name)) assert.ok(text.includes(n), n);
  for (const b of REFERENCE_RULES.buckets) assert.ok(text.includes(`- ${b.key} (`), b.key);
});
