import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { splitPrompt } from "../lib/prompt-eval/splitter.js";

test("keeps exact text and offsets for every piece", () => {
  const p = "- PASS when the agent says mPokket. FAIL otherwise.\n\n- Valid examples: mPokket, mPocket.\n## Rules\n- Mark FAIL if no brand. Invalid examples: hello sir, hi.";
  const r = splitPrompt(p, "P1.S1.C1");
  for (const pc of r.pieces) assert.equal(p.slice(pc.start, pc.end), pc.text);
  assert.ok(r.coverage.ok);
  assert.deepEqual(r.instructions.map(i => i.id), ["P1.S1.C1.I1", "P1.S1.C1.I2", "P1.S1.C1.I3"]);
  assert.equal(r.instructions[2].text, "- Mark FAIL if no brand. Invalid examples: hello sir, hi."); // example attached to its rule
  assert.deepEqual(r.pieces.filter(x => x.kind === "context").map(x => x.reason), ["example list", "heading"]);
});

test("numbered lists are not split at the list number", () => {
  const r = splitPrompt("1. Check the brand.\n2. Check the greeting.", "K");
  assert.deepEqual(r.instructions.map(i => i.text), ["1. Check the brand.", "2. Check the greeting."]);
});

test("every line of every prompt in the engine's taxonomy file is accounted for", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const file = path.resolve(here, "../../../mpokket-aiengine/app/qav2/convoze-legends.json");
  if (!fs.existsSync(file)) return;
  const tax = JSON.parse(fs.readFileSync(file, "utf8"));
  let prompts = 0;
  const walk = v => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) {
      if (/^Prompt \(/.test(k) && typeof x === "string") {
        prompts++;
        const r = splitPrompt(x, "T");
        assert.ok(r.coverage.ok, `uncovered text in a prompt: ${JSON.stringify(r.coverage)}`);
        for (const pc of r.pieces) assert.equal(x.slice(pc.start, pc.end), pc.text);
      } else walk(x);
    }
  };
  walk(tax);
  assert.ok(prompts > 50, `expected many prompts, found ${prompts}`);
});
