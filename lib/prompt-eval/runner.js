// One evaluation run: load the call (read-only), get the original AI result (stored,
// or a re-run through the local engine that saves nothing), split prompts, judge each
// parameter, verify, score, and append the run to data/runs.jsonl.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { loadCall, matchParameters, parseStoredResult } from "./call-data.js";
import { splitPrompt } from "./splitter.js";
import { buildCallBlock, judgeParameter } from "./judge.js";
import { score } from "./rules.js";
import { UserError } from "./mongo-url.js";
import { safeError, logSafe } from "./sanitize.js";
import { listTargets, validateItems, buildItemContext, judgeItem, finalizeItem, summarize as summarizeVariance } from "./variance.js";
import { judgeRuleCheck, finalizeRuleCheck } from "./rule-check.js";
import { REFERENCE_RULES } from "./reference-rules.js";

const jobs = new Map();
const JOB_TTL_MS = 6 * 60 * 60 * 1000;

export function getJob(sessionId, id) {
  const j = jobs.get(String(id || ""));
  if (!j || j.sessionId !== sessionId) throw new UserError("JOB_NOT_FOUND", "This run is not known (the server may have restarted).", 404);
  return j;
}
export function publicJob(j) {
  return { jobId: j.id, kind: j.kind || "prompt-eval", state: j.state, step: j.step, callId: j.callId, params: j.params, error: j.error, runId: j.result?.runId || null, startedAt: j.startedAt, finishedAt: j.finishedAt };
}

/** Load the call for the preview (same data the run uses). */
export async function preview(conn, callId) {
  const call = await loadCall(conn.db, callId);
  return summarizeForPreview(call);
}
/** Inputs for the Condition validator and DPD tabs: transcript, CRM, campaign, duration and the
 *  stored result (as the validator's result array). Same read-only loader as the preview. */
export async function callInput(conn, callId) {
  const call = await loadCall(conn.db, callId);
  const bucket = storedBucket(call);
  const crm = call.crm || {};
  const pick = (...v) => v.map(x => (x === undefined || x === null ? "" : String(x).trim())).find(x => x && !["n/a", "na", "null", "none", "-"].includes(x.toLowerCase())) || null;
  return {
    callId, ids: call.ids, callDate: call.callDate,
    transcript: call.transcript.map(s => ({ role: s.role, time: s.time, text: s.text })),
    crm, crmSource: call.crmSource,
    campaign: call.campaign, category: pick(crm.Category, crm.category, crm.category_1, crm.Category_1),
    durationSeconds: call.durationSeconds,
    stored: call.stored ? { at: call.stored.at, usedLlm: call.stored.usedLlm, speakerType: call.speakerType, overdueBucket: bucket, result: [call.stored.params] } : null
  };
}
/** The overdue bucket the engine recorded in reason_notes ("Overdue bucket: …"). */
function storedBucket(call) {
  const notes = [];
  for (const p of Object.values(call.stored?.params || {})) for (const s of p.subParameters || []) notes.push(String(s.reason_notes || ""));
  return notes.map(n => /Overdue bucket:\s*([0-9A-Za-z\-]+)/i.exec(n)?.[1]).find(Boolean) || null;
}

/** Rule check: the loaded call's transcript against the QA reference rules (one judge call). */
export async function startRuleCheck(o) {
  const call = await loadCall(o.conn.db, o.callId);
  const id = "job_" + crypto.randomBytes(10).toString("hex");
  const job = { id, sessionId: o.sessionId, kind: "rule-check", state: "running", step: "Checking the transcript against the QA reference rules", callId: o.callId,
    params: [{ key: "rules", name: "Transcript vs QA reference rules", state: "running", instructions: 0, error: null }],
    error: null, result: null, startedAt: new Date().toISOString(), finishedAt: null };
  jobs.set(id, job);
  (async () => {
    const r = await judgeRuleCheck({ call, judge: o.judge, llm: o.llm });
    const st = job.params[0];
    st.instructions = r.items.length; st.state = r.ok ? "done" : "error"; st.error = r.ok ? null : r.error;
    const judge = o.judge || {};
    let judgeHost = ""; try { judgeHost = new URL(judge.endpoint).hostname; } catch { /* ignore */ }
    const warnings = [];
    if (!r.bucketInfo.bucket) warnings.push("CRM OverdueDate is missing or not a number, so no bucket benefits, consequences or links were checked.");
    if (!call.speakerType) warnings.push("No stored speaker type, so the rules' speaker type is not compared.");
    const result = {
      kind: "rule-check",
      runId: "qrc_" + new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14) + "_" + crypto.randomBytes(3).toString("hex"),
      createdAt: new Date().toISOString(), callId: o.callId, ids: call.ids, database: o.conn.dbName,
      judge: { model: judge.model, shape: judge.shape, host: judgeHost, effort: judge.effort || null },
      referenceRulesVersion: REFERENCE_RULES.version,
      speakerType: call.speakerType, campaign: call.campaign, durationSeconds: call.durationSeconds,
      warnings, transcript: call.transcript,
      ...finalizeRuleCheck(r, call, { engineBucket: storedBucket(call) }), usage: r.usage
    };
    job.result = result;
    appendRun(o.dataDir, result);
    job.state = "done"; job.step = "Done"; job.finishedAt = new Date().toISOString();
  })().catch(err => {
    logSafe("rule-check", err);
    const s = safeError(err, "The check failed.");
    job.state = "error"; job.error = { code: s.code, message: s.message }; job.finishedAt = new Date().toISOString();
  });
  return job;
}

export function summarizeForPreview(call) {
  let conditions = 0, withResult = 0, changed = 0;
  const params = call.matched.params.map(p => ({
    key: p.key, name: p.name, hasStoredResult: !!p.stored,
    subs: p.subs.map(s => ({
      key: s.key, name: s.name, speakerType: s.speakerType,
      conditions: s.conditions.map(c => {
        conditions++; if (c.stored) withResult++; if (c.promptChangedAfterResult) changed++;
        return { key: c.key, name: c.name, promptField: c.promptField, instructionCount: splitPrompt(c.prompt, c.key).instructions.length, storedStatus: c.stored?.status ?? null, promptChangedAfterResult: c.promptChangedAfterResult };
      })
    }))
  }));
  return {
    ids: call.ids, callDate: call.callDate, campaign: call.campaign, durationSeconds: call.durationSeconds, speakerType: call.speakerType,
    transcript: call.transcript, crm: call.crm, crmSource: call.crmSource,
    storedResult: call.stored ? { usedLlm: call.stored.usedLlm, at: call.stored.at } : null,
    params, counts: { parameters: params.length, conditions, conditionsWithStoredResult: withResult, promptsChangedAfterResult: changed },
    unmatchedStoredParameters: call.matched.unmatchedStoredParameters,
    targets: listTargets(call)
  };
}

/**
 * QA disagreement check: one judge call per item the reviewer disagrees with.
 * Validates the items against the call before any LLM call is made.
 * @param {object} o  sessionId, conn, callId, items[{target, expected, reason}], judge, llm, dataDir, engineDir
 */
export async function startVarianceRun(o) {
  const call = await loadCall(o.conn.db, o.callId);
  const items = validateItems(call, o.items);
  const id = "job_" + crypto.randomBytes(10).toString("hex");
  const job = { id, sessionId: o.sessionId, kind: "qa-variance", state: "running", step: "Checking QA disagreements", callId: o.callId,
    params: items.map(i => ({ key: i.target, name: `${i.label}: ${i.aiValue ?? "none"} → ${i.expected}`, state: "queued", instructions: 0, error: null })),
    error: null, result: null, startedAt: new Date().toISOString(), finishedAt: null };
  jobs.set(id, job);
  executeVariance(job, call, items, o).catch(err => {
    logSafe("variance", err);
    const s = safeError(err, "The check failed.");
    job.state = "error"; job.error = { code: s.code, message: s.message }; job.finishedAt = new Date().toISOString();
  });
  return job;
}

async function executeVariance(job, call, items, o) {
  call.resultSource = "stored";
  const speakerItem = items.find(i => i.kind === "speakerType");
  const ctxs = items.map(i => buildItemContext(call, i, { engineDir: o.engineDir, speakerExpected: speakerItem?.expected }));
  items.forEach((it, k) => { job.params[k].instructions = ctxs[k].lines.length; });
  const callBlock = buildCallBlock(call);
  const out = new Array(items.length), usage = [];
  const runOne = async k => {
    const st = job.params[k]; st.state = "running";
    const r = await judgeItem({ call, item: items[k], ctx: ctxs[k], judge: o.judge, llm: o.llm, callBlock });
    usage.push(...(r.usage || []));
    out[k] = finalizeItem(items[k], ctxs[k], r, call);
    st.state = r.ok ? "done" : "error"; st.error = r.ok ? null : r.error;
  };
  // First item alone so Claude caches the call data; then 3 at a time.
  await runOne(0);
  const queue = items.map((_, k) => k).slice(1);
  await Promise.all(Array.from({ length: Math.min(3, queue.length) }, async () => { while (queue.length) await runOne(queue.shift()); }));

  const judge = o.judge || {};
  let judgeHost = ""; try { judgeHost = new URL(judge.endpoint).hostname; } catch { /* ignore */ }
  const warnings = [];
  if (!call.stored) warnings.push("This call has no stored AI result, so the stored values are shown as \"none\".");
  if (items.some(i => i.kind === "speakerType") && !call.globalRules?.speakerClassification) warnings.push("The connected database has no qaglobalrules.speakerClassification; only the engine's fixed customer-type instructions were used.");
  warnings.push("The speaker type is read from the engine's reason_notes (\"Speaker type: …\"); no stored record says which prompt variant was used.");
  const result = {
    kind: "qa-variance",
    runId: "qav_" + new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14) + "_" + crypto.randomBytes(3).toString("hex"),
    createdAt: new Date().toISOString(),
    callId: o.callId, ids: call.ids, database: o.conn.dbName,
    judge: { model: judge.model, shape: judge.shape, host: judgeHost, effort: judge.effort || null },
    storedResult: { usedLlm: call.stored?.usedLlm || null, at: call.stored?.at || null },
    speakerType: call.speakerType, campaign: call.campaign, durationSeconds: call.durationSeconds,
    warnings, transcript: call.transcript,
    items: out, summary: summarizeVariance(out), usage
  };
  job.result = result;
  appendRun(o.dataDir, result);
  job.state = "done"; job.step = "Done"; job.finishedAt = new Date().toISOString();
}

/**
 * @param {object} o
 * @param {string} o.sessionId
 * @param {{db:any, dbName:string}} o.conn
 * @param {string} o.callId
 * @param {{shape,endpoint,apiKey,model,effort}} o.judge
 * @param {null|((call)=>Promise<object>)} o.rerun  returns the engine's QA response, or null to forbid re-run
 * @param {string[]} [o.onlyParams] parameter keys to judge (default all)
 * @param {Function} [o.llm] injectable judge transport (tests)
 * @param {string} o.dataDir
 */
export function startRun(o) {
  const id = "job_" + crypto.randomBytes(10).toString("hex");
  const job = { id, sessionId: o.sessionId, state: "running", step: "Loading the call", callId: o.callId, params: [], error: null, result: null, startedAt: new Date().toISOString(), finishedAt: null };
  jobs.set(id, job);
  for (const [k, j] of jobs) if (j.finishedAt && Date.now() - Date.parse(j.finishedAt) > JOB_TTL_MS) jobs.delete(k);
  execute(job, o).catch(err => {
    logSafe("run", err);
    const s = safeError(err, "The run failed.");
    job.state = "error"; job.error = { code: s.code, message: s.message }; job.finishedAt = new Date().toISOString();
  });
  return job;
}

async function execute(job, o) {
  const call = await loadCall(o.conn.db, o.callId);
  const warnings = [];
  call.resultSource = "stored";
  if (!call.stored) {
    if (!o.rerun) throw new UserError("NO_STORED_RESULT", "This call has no stored AI result. Tick \"Re-run the engine if no stored result\" to evaluate a fresh, unsaved run.", 422);
    job.step = "No stored result: re-running the local engine (nothing is saved)";
    const resp = await o.rerun(call);
    const parsed = parseStoredResult(resp?.result ?? resp);
    if (!parsed) throw new UserError("RERUN_FAILED", "The engine re-run returned no usable result.", 502);
    call.stored = { source: "re-run", usedLlm: o.judge?.engineModel || null, at: new Date().toISOString(), params: parsed };
    const speaker = Object.values(parsed).flatMap(p => p.subParameters || []).map(s => /Speaker type:\s*([^;\n]+)/i.exec(String(s.reason_notes || ""))?.[1]?.trim()).find(Boolean);
    call.speakerType = speaker || call.speakerType;
    call.matched = matchParameters(call._taxonomyDocs, parsed, call.speakerType, null);
    call.resultSource = "re-run";
    warnings.push("RE-RUN: no stored result existed, so the local engine was run without saving. The engine used its own taxonomy (QA_V2_TAXONOMY_URL), which can differ from the prompts in the connected database.");
  }
  if (call.matched.unmatchedStoredParameters.length) warnings.push(`Stored result has parameters with no matching prompt: ${call.matched.unmatchedStoredParameters.join(", ")}.`);
  const changed = call.matched.params.flatMap(p => p.subs.flatMap(s => s.conditions)).filter(c => c.promptChangedAfterResult);
  if (changed.length) warnings.push(`${changed.length} prompt(s) were edited after this result was produced; the AI may have used older wording (marked per condition).`);
  warnings.push("No stored record says which prompt variant was used; it is taken from the speaker type the engine recorded (reason_notes).");

  const selected = call.matched.params.filter(p => !o.onlyParams?.length || o.onlyParams.includes(p.key));
  const splits = {};
  for (const p of selected) for (const s of p.subs) for (const c of s.conditions) splits[c.key] = splitPrompt(c.prompt, c.key);
  job.params = selected.map(p => ({ key: p.key, name: p.name, state: "queued", instructions: p.subs.reduce((n, s) => n + s.conditions.reduce((m, c) => m + splits[c.key].instructions.length, 0), 0), error: null }));
  job.step = "Judging prompts";

  const callBlock = buildCallBlock(call);
  const results = {};
  const runOne = async p => {
    const st = job.params.find(x => x.key === p.key);
    st.state = "running";
    const r = await judgeParameter({ param: p, splits, call, judge: o.judge, llm: o.llm, callBlock });
    results[p.key] = r;
    st.state = r.ok ? "done" : "error"; st.error = r.ok ? null : r.error; st.attempts = r.attempts;
  };
  // First parameter alone so Claude caches the shared call data; then 3 at a time.
  if (selected.length) await runOne(selected[0]);
  const queue = selected.slice(1);
  await Promise.all(Array.from({ length: Math.min(3, queue.length) }, async () => { while (queue.length) await runOne(queue.shift()); }));

  job.step = "Scoring";
  const result = assemble(call, selected, splits, results, warnings, o);
  job.result = result;
  appendRun(o.dataDir, result);
  job.state = "done"; job.step = "Done"; job.finishedAt = new Date().toISOString();
}

function assemble(call, selected, splits, results, warnings, o) {
  const all = [], issues = [];
  let pieces = 0, context = 0, notJudged = 0, coverageFailures = 0;
  const params = selected.map(p => {
    const r = results[p.key] || { ok: false, error: "not run" };
    const byId = new Map((r.findings || []).map(f => [f.id, f]));
    const pFindings = [];
    const subs = p.subs.map(s => ({
      key: s.key, name: s.name, speakerType: s.speakerType, stored: s.stored,
      conditions: s.conditions.map(c => {
        const sp = splits[c.key];
        if (!sp.coverage.ok) coverageFailures++;
        const outPieces = sp.pieces.map(pc => {
          pieces++;
          if (pc.kind === "context") { context++; return { ...pc }; }
          const f = byId.get(pc.id) || null;
          if (!f) notJudged++;
          if (f) { pFindings.push({ ...f, param: p.key, sub: s.key, condition: c.key }); }
          return { ...pc, finding: f };
        });
        return { key: c.key, name: c.name, definition: c.definition, promptField: c.promptField, prompt: c.prompt, promptChangedAfterResult: c.promptChangedAfterResult, stored: c.stored, coverage: sp.coverage, pieces: outPieces };
      })
    }));
    all.push(...pFindings);
    for (const i of r.issues || []) issues.push({ ...i, param: p.key, paramName: p.name });
    return { key: p.key, name: p.name, error: r.ok ? null : r.error, attempts: r.attempts ?? 0, subs, score: score(pFindings) };
  });
  for (const f of all) if (f.cause === "PROMPT_FAULT" || f.cause === "MISSING_POINT") {
    const pc = params.flatMap(p => p.subs.flatMap(s => s.conditions)).find(c => c.key === f.condition)?.pieces.find(x => x.id === f.id);
    issues.push({ kind: "line", conditionKey: f.condition, param: f.param, paramName: params.find(p => p.key === f.param)?.name, cause: f.cause, faultType: null, relatedIds: [f.id],
      reason: f.reason, confidence: f.confidence, currentText: pc?.text ?? null, suggestedRewrite: f.suggestedRewrite, suspected: true, evidence: f.evidence });
  }
  const judge = o.judge || {};
  let judgeHost = ""; try { judgeHost = new URL(judge.endpoint).hostname; } catch { /* ignore */ }
  return {
    runId: "run_" + new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14) + "_" + crypto.randomBytes(3).toString("hex"),
    createdAt: new Date().toISOString(),
    callId: o.callId, ids: call.ids, database: o.conn.dbName,
    judge: { model: judge.model, shape: judge.shape, host: judgeHost, effort: judge.effort || null },
    resultSource: call.resultSource, storedResult: { usedLlm: call.stored?.usedLlm || null, at: call.stored?.at || null },
    speakerType: call.speakerType, campaign: call.campaign, durationSeconds: call.durationSeconds,
    warnings,
    transcript: call.transcript,
    params,
    summary: score(all),
    coverage: { pieces, instructions: pieces - context, context, judged: pieces - context - notJudged, notJudged, coverageFailures, allAccounted: coverageFailures === 0 },
    issues,
    usage: Object.values(results).flatMap(r => r.usage || [])
  };
}

/** Append one run as one JSON line. The connection string is never part of it. */
export function appendRun(dataDir, result) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, "runs.jsonl");
  fs.appendFileSync(file, JSON.stringify(result) + "\n", { mode: 0o600 });
}
export function listRuns(dataDir, limit = 50) {
  const file = path.join(dataDir, "runs.jsonl");
  if (!fs.existsSync(file)) return [];
  const out = [];
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      out.push({ runId: r.runId, kind: r.kind || "prompt-eval", createdAt: r.createdAt, callId: r.callId, database: r.database, judgeModel: r.judge?.model, resultSource: r.resultSource, executionPct: r.summary?.executionPct, total: r.summary?.total, issues: r.issues?.length || 0,
        ...(r.kind === "qa-variance" ? { items: r.items?.length || 0, promptSatisfied: r.summary?.promptSatisfied ?? 0, promptNotSatisfied: r.summary?.promptNotSatisfied ?? 0 } : {}),
        ...(r.kind === "rule-check" ? { ruleSummary: r.summary || null, ruleError: r.error || null } : {}) });
    } catch { /* skip a damaged line */ }
  }
  return out.reverse().slice(0, limit);
}
export function readRun(dataDir, runId) {
  const file = path.join(dataDir, "runs.jsonl");
  if (!fs.existsSync(file)) return null;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.includes(`"runId":"${runId}"`)) continue;
    try { return JSON.parse(line); } catch { return null; }
  }
  return null;
}
