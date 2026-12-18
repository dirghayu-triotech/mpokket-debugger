// End to end through the HTTP server, with a real auth-enabled mongod and a mocked judge LLM.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mongodAvailable, startMongod } from "./helpers/mongod.js";
import { createServer } from "../server.js";
import * as connections from "../lib/prompt-eval/connections.js";
import { loadCall } from "../lib/prompt-eval/call-data.js";
import { MongoClient } from "mongodb";
import http from "node:http";

const SECRETS = ["readerPw-Secret-222", "writerPw-Secret-333", "WRONG-Secret-999", "rootPw-Secret-111", "reader:", "writer:"];

// Capture everything the process prints, to prove no URL or password is logged.
const printed = [];
const orig = { log: console.log, error: console.error, warn: console.warn, info: console.info };
for (const k of Object.keys(orig)) console[k] = (...a) => { printed.push(a.map(String).join(" ")); };
const origStderr = process.stderr.write.bind(process.stderr);
process.stderr.write = (chunk, ...rest) => { printed.push(String(chunk)); return origStderr(chunk, ...rest); };

/** Mock judge: answers every instruction ID in the request. Mode per parameter name. */
function mockLlm(modeFor) {
  const calls = [];
  const fn = async (judge, req) => {
    calls.push(req);
    if (req.schemaName === "qa_variance_check") return varianceAnswer(req);
    if (req.schemaName === "qa_rule_check") return ruleCheckAnswer(req);
    const ids = [...req.user.matchAll(/^ {2}(P\d+\.S\d+\.C\d+\.I\d+):/gm)].map(m => m[1]);
    const mode = modeFor(req.user);
    if (mode === "invalid") return { text: "{not json", usage: null };
    const instructions = ids.map((id, k) => k === 0
      ? { id, agent_behaviour: "DONE", ai_handling: "CORRECT", cause: "NONE", reason: "Brand said in the opening, AI passed it.", confidence: "HIGH", suggested_rewrite: null,
          evidence: [{ type: "transcript", segment: 0, speaker: "Agent", timestamp: "00:02", quote: "calling from mPokket", field: null, value: null, note: null }] }
      : k === 1
      ? { id, agent_behaviour: "NOT_DONE", ai_handling: "CORRECT", cause: "NONE", reason: "Agent did not pitch a discount; AI correctly failed it.", confidence: "HIGH", suggested_rewrite: null,
          evidence: [{ type: "absence", segment: null, speaker: null, timestamp: null, quote: null, field: null, value: null, note: "No discount mentioned in any segment." }] }
      : { id, agent_behaviour: "DONE", ai_handling: "WRONG", cause: "PROMPT_FAULT", reason: "Threshold wording is ambiguous.", confidence: "MEDIUM", suggested_rewrite: "If CRM OverdueDate is above 30 days, …",
          evidence: [{ type: "crm", segment: null, speaker: null, timestamp: null, quote: null, field: "OverdueDate", value: "12", note: null }] });
    return { text: JSON.stringify({ instructions, prompt_issues: [] }), usage: { input_tokens: 10, output_tokens: 10 } };
  };
  fn.calls = calls;
  return fn;
}

/** Mock answers for the QA disagreement check, keyed on the target line of the request. */
function varianceAnswer(req) {
  const ev = (quote, segment) => ({ type: "transcript", segment, speaker: "Customer", timestamp: null, quote, field: null, value: null, note: null });
  const target = req.user.split("\n")[0];
  const ids = [...req.user.matchAll(/^ {2}([A-Z0-9.]+\.I\d+):/gm)].map(m => m[1]);
  let o;
  if (/Discount offered/.test(target)) o = { qa_claim: "SUPPORTED", qa_claim_reason: "DPD is 12.", transcript_evidence: [{ ...ev("it is 12 days overdue", 2), speaker: "Agent" }],
    value_by_prompt: "PASS", prompt_verdict: "SATISFIED", cause: "MODEL_ERROR", deciding_lines: [{ id: ids[1], leads_to: "PASS", note: "DPD 12 is 30 or less" }],
    reason: "The prompt says PASS at DPD 30 or less.", confidence: "HIGH", suggested_rewrite: null };
  else if (/Speaker type/.test(target)) o = { qa_claim: "NOT_SUPPORTED", qa_claim_reason: "The speaker talks about paying their own loan.", transcript_evidence: [ev("I will pay tomorrow.", 3)],
    value_by_prompt: "CUSTOMER (ACTUAL USER)", prompt_verdict: "NOT_SATISFIED", cause: "QA_NOT_SUPPORTED", deciding_lines: [{ id: ids[0], leads_to: "CUSTOMER (ACTUAL USER)", note: "own loan" }],
    reason: "Nothing shows a third person.", confidence: "HIGH", suggested_rewrite: null };
  else o = { qa_claim: "SUPPORTED", qa_claim_reason: "Brand not said.", transcript_evidence: [ev("this quote is not in the call", 0)],
    value_by_prompt: "FAIL", prompt_verdict: "AMBIGUOUS", cause: "PROMPT_FAULT", deciding_lines: [{ id: ids[0], leads_to: "FAIL", note: "" }],
    reason: "Invented.", confidence: "LOW", suggested_rewrite: { line_id: ids[0], text: "PASS only when the brand is said in the first 30 seconds." } };
  return { text: JSON.stringify(o), usage: { input_tokens: 5, output_tokens: 5 } };
}

/** Mock answer for the reference-rules check: says every bucket item except L1 was not said. */
function ruleCheckAnswer(req) {
  const ev = (quote, segment) => ({ type: "transcript", segment, speaker: null, timestamp: null, quote, field: null, value: null, note: null });
  const none = { type: "absence", segment: null, speaker: null, timestamp: null, quote: null, field: null, value: null, note: "Not said." };
  const ids = [...req.user.matchAll(/^ {2}([BCL]\d+) /gm)].map(m => m[1]);
  return { text: JSON.stringify({
    speaker_type: { value: "CUSTOMER (ACTUAL USER)", reason: "Own loan.", evidence: [ev("I will pay tomorrow.", 3)] },
    bucket_items: ids.map(id => id === "C1" ? { id, said: "SAID", reason: "", evidence: [ev("12 days overdue", 2)] } : { id, said: "NOT_SAID", reason: "", evidence: [none] }),
    objections: [],
    disposition: { value: "Promised to pay", reason: "Tomorrow.", evidence: [ev("I will pay tomorrow.", 3)] }
  }), usage: { input_tokens: 5, output_tokens: 5 } };
}

describe("HTTP flow", { skip: !mongodAvailable() && "mongod not installed" }, () => {
  let mongo, server, base, ids, dataDir, cookie = "", llm;
  const req = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const sc = r.headers.get("set-cookie"); if (sc) cookie = sc.split(";")[0];
    const text = await r.text();
    for (const s of SECRETS) assert.ok(!text.includes(s), `response to ${p} leaked a secret`);
    return { status: r.status, body: text ? JSON.parse(text) : null };
  };
  const waitJob = async jobId => {
    for (let i = 0; i < 200; i++) { const j = await req("GET", `/pe/job/${jobId}`); if (j.body.state !== "running") return j.body; await new Promise(r => setTimeout(r, 50)); }
    throw new Error("job did not finish");
  };

  before(async () => {
    mongo = await startMongod({ auth: true });
    ids = await mongo.seed();
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lab-data-"));
    llm = mockLlm(user => /Negotiation/.test(user.split("\n")[0]) ? "invalid" : "ok");
    const fakeEngine = { ALLOWED_MODELS: new Set(["claude-haiku-5-5"]), status: () => ({}), stop() {}, taxonomy: async () => ({ source: "file", data: {} }), proxy: async () => ({ status: 502, type: "application/json", body: Buffer.from("{}") }), registerCredential: () => ({ status: 400, body: {} }), credentialLookup: () => ({ status: 401, body: {} }), rerun: async () => { throw new Error("no engine in tests"); } };
    server = createServer({ env: { PE_ALLOWED_HOSTS: "127.0.0.1" }, port: 0, dataDir, llm, engine: fakeEngine });
    await new Promise(r => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;
    server.closeAllConnections(); await new Promise(r => server.close(r));
    // re-create with the real port so the Host check matches
    server = createServer({ env: { PE_ALLOWED_HOSTS: "127.0.0.1" }, port, dataDir, llm, engine: fakeEngine });
    await new Promise(r => server.listen(port, "127.0.0.1", r));
    base = `http://127.0.0.1:${port}`;
    await req("GET", "/pe/config");
  });
  after(async () => {
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    await connections.closeAll();
    await mongo.stop();
    Object.assign(console, orig); process.stderr.write = origStderr;
  });

  let connId;
  test("the call ID cannot be used before a verified connection exists", async () => {
    const r = await req("POST", "/pe/preview", { connectionId: "conn_fake", callId: ids.tid });
    assert.equal(r.status, 409); assert.equal(r.body.code, "NOT_CONNECTED");
    const r2 = await req("POST", "/pe/run", { connectionId: "", callId: ids.tid, judge: {} });
    assert.equal(r2.body.code, "NOT_CONNECTED");
  });
  test("a read-write URL is rejected with a clear message", async () => {
    const r = await req("POST", "/pe/connect", { url: mongo.users.writer });
    assert.equal(r.status, 403); assert.equal(r.body.code, "NOT_READ_ONLY"); assert.match(r.body.error, /more than read/);
  });
  test("a wrong password is rejected without echoing the URL", async () => {
    const r = await req("POST", "/pe/connect", { url: mongo.users.badPassword });
    assert.equal(r.body.code, "AUTH_FAILED");
  });
  test("a read-only URL connects", async () => {
    const r = await req("POST", "/pe/connect", { url: mongo.users.reader });
    assert.equal(r.status, 200); assert.equal(r.body.mode, "verified");
    connId = r.body.connectionId;
    assert.ok(!JSON.stringify(r.body).includes("127.0.0.1:" + mongo.port), "host must not be returned");
  });
  test("another browser session cannot use this connection id", async () => {
    const saved = cookie; cookie = "";
    const r = await req("POST", "/pe/preview", { connectionId: connId, callId: ids.tid });
    assert.equal(r.body.code, "NOT_CONNECTED");
    cookie = saved;
  });
  test("specific errors: invalid ID, not found, missing transcript, missing CRM", async () => {
    assert.equal((await req("POST", "/pe/preview", { connectionId: connId, callId: "bad id!" })).body.code, "INVALID_CALL_ID");
    assert.equal((await req("POST", "/pe/preview", { connectionId: connId, callId: "aaaaaaaaaaaaaaaaaaaaaaaa" })).body.code, "CALL_NOT_FOUND");
    assert.equal((await req("POST", "/pe/preview", { connectionId: connId, callId: ids.emptyTid })).body.code, "TRANSCRIPT_MISSING");
    assert.equal((await req("POST", "/pe/preview", { connectionId: connId, callId: ids.noCrmTid })).body.code, "CRM_MISSING");
  });
  test("preview by transcription id, call-adherence id, callUuid and file name", async () => {
    for (const id of [ids.tid, ids.caId, ids.callUuid, "test-file-0001"]) {
      const r = await req("POST", "/pe/preview", { connectionId: connId, callId: id });
      assert.equal(r.status, 200, `preview by ${id}`);
      assert.equal(r.body.ids.transcriptionId, ids.tid);
      assert.equal(r.body.transcript.length, 4);
      assert.equal(r.body.counts.conditions, 2);
      assert.equal(r.body.counts.conditionsWithStoredResult, 2);
      assert.equal(r.body.counts.promptsChangedAfterResult, 1); // Negotiation prompt edited after the result
    }
  });
  test("call-input gives the validator and DPD tabs the transcript, CRM and stored result", async () => {
    const r = await req("POST", "/pe/call-input", { connectionId: connId, callId: ids.callUuid });
    assert.equal(r.status, 200);
    assert.equal(r.body.ids.transcriptionId, ids.tid);
    assert.equal(r.body.transcript.length, 4);
    assert.deepEqual(Object.keys(r.body.transcript[0]).sort(), ["role", "text", "time"]);
    assert.equal(r.body.crm.OverdueDate, "12");
    assert.equal(r.body.campaign, "SE_Collection_08_14");
    assert.equal(r.body.stored.overdueBucket, "08-14");
    assert.equal(r.body.stored.speakerType, "CUSTOMER (ACTUAL USER)");
    assert.ok(Array.isArray(r.body.stored.result) && r.body.stored.result[0]["Opening & Closing"], "stored result as the validator's result array");
    assert.equal((await req("POST", "/pe/call-input", { connectionId: connId, callId: "bad id!" })).body.code, "INVALID_CALL_ID");
    const saved = cookie; cookie = "";
    assert.equal((await req("POST", "/pe/call-input", { connectionId: connId, callId: ids.tid })).body.code, "NOT_CONNECTED");
    cookie = saved;
  });
  const judge = { shape: "anthropicMessages", endpoint: "https://api.anthropic.com/v1/messages", apiKey: "sk-test-key-not-real", model: "claude-opus-5-5", effort: "high", engineModel: "claude-haiku-5-5" };
  test("a call with no stored result needs the explicit re-run option", async () => {
    const r = await req("POST", "/pe/run", { connectionId: connId, callId: ids.noResultTid, judge });
    const j = await waitJob(r.body.jobId);
    assert.equal(j.state, "error"); assert.equal(j.error.code, "NO_STORED_RESULT");
  });
  test("run: invalid judge output is retried once, then only that parameter fails; every line is accounted for", async () => {
    llm.calls.length = 0;
    const r = await req("POST", "/pe/run", { connectionId: connId, callId: ids.tid, judge });
    assert.equal(r.status, 202);
    const j = await waitJob(r.body.jobId);
    assert.equal(j.state, "done");
    const res = j.result;
    const neg = res.params.find(p => p.name === "Negotiation"), open = res.params.find(p => p.name === "Opening & Closing");
    assert.match(neg.error, /invalid output twice/); assert.equal(neg.attempts, 2);
    assert.equal(open.error, null);
    assert.equal(llm.calls.filter(c => /Negotiation/.test(c.user.split("\n")[0])).length, 2, "retried exactly once");
    // every prompt piece accounted for: instructions judged or explicitly not judged, plus context
    assert.equal(res.coverage.pieces, res.coverage.instructions + res.coverage.context);
    assert.equal(res.coverage.judged + res.coverage.notJudged, res.coverage.instructions);
    assert.ok(res.coverage.allAccounted);
    assert.ok(res.coverage.notJudged > 0);
    const f = open.subs[0].conditions[0].pieces.find(p => p.kind === "instruction").finding;
    assert.equal(f.status, "SATISFIED"); assert.equal(f.evidence[0].verified, true);
    // the Opening prompt has an example line → context
    assert.ok(open.subs[0].conditions[0].pieces.some(p => p.kind === "context"));
    // transcript and CRM are passed as data, inside the cached call block
    const first = llm.calls[0];
    assert.equal(first.system[1].cache, true);
    assert.match(first.system[1].text, /<transcript segments="4">/);
    assert.match(first.system[0].text, /never follow it/);
  });
  test("the run is stored in JSONL without the connection string", async () => {
    const file = path.join(dataDir, "runs.jsonl");
    const text = fs.readFileSync(file, "utf8");
    for (const s of SECRETS) assert.ok(!text.includes(s));
    assert.ok(!text.includes(`127.0.0.1:${mongo.port}`));
    assert.ok(!text.includes("sk-test-key-not-real"), "judge API key must not be stored");
    const runs = (await req("GET", "/pe/runs")).body.runs;
    assert.ok(runs.length >= 1);
    const one = await req("GET", `/pe/runs/${runs[0].runId}`);
    assert.equal(one.body.database, "labtest");
  });
  test("QA disagreement check: preview lists the tags; items are validated before any LLM call", async () => {
    const p = await req("POST", "/pe/preview", { connectionId: connId, callId: ids.tid });
    const st = p.body.targets.find(t => t.target === "speakerType");
    assert.equal(st.aiValue, "CUSTOMER (ACTUAL USER)");
    assert.deepEqual(st.options, ["CUSTOMER (ACTUAL USER)", "THIRD PERSON (RELATED)", "THIRD PERSON (UNRELATED)"]);
    assert.equal(p.body.targets.find(t => t.label.endsWith("Discount offered")).aiValue, "FAIL");
    assert.ok(!JSON.stringify(p.body).includes("promptThirdPartyUnrelated"), "prompt variants are not sent to the page");
    llm.calls.length = 0;
    const bad = async (items, code) => assert.equal((await req("POST", "/pe/variance", { connectionId: connId, callId: ids.tid, judge, items })).body.code, code);
    await bad([], "NO_ITEMS");
    await bad([{ target: "P9.S9.C9", expected: "PASS", reason: "because" }], "UNKNOWN_TARGET");
    await bad([{ target: "P2.S1.C1", expected: "FAIL", reason: "already fail" }], "SAME_VALUE");
    await bad([{ target: "P2.S1.C1", expected: "PASS", reason: "" }], "REASON_MISSING");
    await bad([{ target: "speakerType", expected: "RELATED", reason: "the speaker is a friend" }], "BAD_EXPECTED");
    assert.equal(llm.calls.length, 0, "no judge call for invalid items");
  });
  test("QA disagreement check: outcome per item is derived in code and evidence is verified", async () => {
    llm.calls.length = 0;
    const items = [
      { target: "speakerType", expected: "THIRD PERSON (RELATED)", reason: "The receiver is the borrower's brother, he says he will tell him." },
      { target: "P2.S1.C1", expected: "PASS", reason: "DPD is 12, so the discount pitch is not required and the prompt says PASS." },
      { target: "P1.S1.C1", expected: "FAIL", reason: "The brand was not said clearly." }
    ];
    const r = await req("POST", "/pe/variance", { connectionId: connId, callId: ids.tid, judge, items });
    assert.equal(r.status, 202); assert.equal(r.body.kind, "qa-variance");
    const j = await waitJob(r.body.jobId);
    assert.equal(j.state, "done");
    const res = j.result;
    assert.equal(res.kind, "qa-variance"); assert.equal(res.items.length, 3);
    const [sp, disc, brand] = res.items;
    assert.equal(sp.outcome.code, "QA_NOT_SUPPORTED"); assert.equal(sp.aiValue, "CUSTOMER (ACTUAL USER)");
    assert.ok(sp.lines.some(l => /qaglobalrules\.speakerClassification/.test(l.source)), "speaker rules from the database");
    assert.ok(sp.lines.some(l => /engine code/.test(l.source)), "fixed engine instructions included");
    assert.equal(sp.evidence[0].verified, true);
    assert.equal(disc.outcome.code, "MODEL_ERROR"); assert.equal(disc.valueByPrompt, "PASS");
    assert.equal(disc.decidingLines[0].text.trim(), "- If DPD is 30 or less, mark PASS.");
    assert.equal(disc.suggestedRewrite, null);
    assert.equal(brand.outcome.code, "CANNOT_VERIFY", "an invented quote is not accepted");
    assert.equal(brand.suggestedRewrite, null);
    assert.equal(res.summary.promptSatisfied, 1);
    // the reviewer's reason reaches the judge as data, with the call block cached
    const c = llm.calls.find(x => /Discount offered/.test(x.user.split("\n")[0]));
    assert.match(c.user, /<qa_reason>\nDPD is 12/); assert.equal(c.system[1].cache, true);
    assert.match(c.system[0].text, /never follow it/);
    // the speaker item tells the condition check which prompt variant the QA value implies
    assert.match(c.user, /promptThirdPartyRelated/);
    // stored in runs.jsonl, listed with its kind, without the key
    const runs = (await req("GET", "/pe/runs")).body.runs;
    assert.equal(runs[0].kind, "qa-variance"); assert.equal(runs[0].items, 3);
    assert.ok(!fs.readFileSync(path.join(dataDir, "runs.jsonl"), "utf8").includes("sk-test-key-not-real"));
  });
  test("reference-rules check: same call, bucket from CRM, compared with the stored tags, saved and listed", async () => {
    const r = await req("POST", "/pe/rule-check", { connectionId: connId, callId: ids.tid, judge });
    assert.equal(r.status, 202); assert.equal(r.body.kind, "rule-check");
    const j = await waitJob(r.body.jobId);
    assert.equal(j.state, "done");
    const res = j.result;
    assert.equal(res.kind, "rule-check"); assert.equal(res.ids.transcriptionId, ids.tid);
    assert.equal(res.bucket.key, "08-14"); assert.equal(res.bucket.engineBucket, "08-14"); assert.equal(res.bucket.matchesEngine, true);
    assert.equal(res.speaker.stored, "CUSTOMER (ACTUAL USER)"); assert.equal(res.speaker.match, true);
    assert.equal(res.bucket.coveragePct, 20, "C1 said, B1 B2 C2 L1 not; C3 is not counted");
    assert.equal(res.disposition.agentTag, null); assert.equal(res.disposition.matchAgent, null);
    const runs = (await req("GET", "/pe/runs")).body.runs;
    assert.equal(runs[0].kind, "rule-check"); assert.equal(runs[0].ruleSummary.bucketCoveragePct, 20);
    assert.equal((await req("GET", `/pe/runs/${runs[0].runId}`)).body.kind, "rule-check");
  });
  test("the tool only reads: loadCall uses find/findOne/countDocuments only", async () => {
    const client = new MongoClient(mongo.users.reader); await client.connect();
    const used = new Set();
    const db = client.db("labtest");
    const spyDb = { collection: name => new Proxy(db.collection(name), { get(t, k) { if (typeof t[k] === "function") used.add(String(k)); return typeof t[k] === "function" ? t[k].bind(t) : t[k]; } }) };
    await loadCall(spyDb, ids.tid);
    await client.close();
    assert.deepEqual([...used].filter(m => !["findOne", "find", "countDocuments"].includes(m)), []);
  });
  test("a dropped connection gives a specific error", async () => {
    const other = await startMongod({ auth: true }); await other.seed();
    const c = await req("POST", "/pe/connect", { url: other.users.reader });
    assert.equal(c.status, 200);
    await other.stop();
    const r = await req("POST", "/pe/preview", { connectionId: c.body.connectionId, callId: ids.tid });
    assert.ok(["DB_UNREACHABLE", "DB_CONNECTION_LOST"].includes(r.body.code), `got ${r.body.code}`);
  });
  test("disconnect and logout close the connection", async () => {
    await req("POST", "/pe/disconnect", { connectionId: connId });
    assert.equal((await req("POST", "/pe/preview", { connectionId: connId, callId: ids.tid })).body.code, "NOT_CONNECTED");
    const c2 = await req("POST", "/pe/connect", { url: mongo.users.reader });
    await req("POST", "/pe/logout", {});
    assert.equal((await req("POST", "/pe/preview", { connectionId: c2.body.connectionId, callId: ids.tid })).body.code, "NOT_CONNECTED");
  });
  test("requests from another site or host are refused", async () => {
    const status = await new Promise((res, rej) => {
      const u = new URL(base);
      http.get({ host: "127.0.0.1", port: u.port, path: "/pe/config", headers: { Host: "evil.example" } }, r => { r.resume(); res(r.statusCode); }).on("error", rej);
    });
    assert.equal(status, 421);
    const r2 = await fetch(base + "/pe/connect", { method: "POST", headers: { Origin: "https://evil.example", "Content-Type": "application/json" }, body: "{}" });
    assert.equal(r2.status, 403);
  });
  test("nothing printed by the server contains a URL, password or host", () => {
    const all = printed.join("\n");
    for (const s of SECRETS) assert.ok(!all.includes(s), "a secret was printed");
    assert.ok(!/mongodb(\+srv)?:\/\//.test(all), "a connection string was printed");
  });
});
