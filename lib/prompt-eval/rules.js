// Pure rules: no I/O. Everything that decides a status, verifies evidence or
// computes a number lives here, in code, so it can be tested and is never left
// to the LLM.

export const STATUSES = ["SATISFIED", "PARTIAL", "NOT_SATISFIED", "NOT_APPLICABLE", "CANNOT_VERIFY"];
export const CAUSES = ["PROMPT_FAULT", "MISSING_POINT", "MODEL_ERROR", "DATA_ISSUE"];

/**
 * The judge reports two separate facts; the status is derived here.
 *   agent : what the HUMAN agent did   DONE | NOT_DONE | PARTIAL | NOT_OCCURRED | UNCLEAR
 *   ai    : how the AI RESULT applied this instruction  CORRECT | PARTIAL | WRONG | IGNORED | UNCLEAR
 * The status is about the AI's execution of the prompt, never about the agent:
 * an agent who skipped the greeting, correctly marked FAIL by the AI, is SATISFIED.
 */
export function deriveStatus(agent, ai) {
  if (ai === "UNCLEAR") return "CANNOT_VERIFY";
  if (agent === "NOT_OCCURRED") return ai === "CORRECT" ? "NOT_APPLICABLE" : (ai === "PARTIAL" ? "PARTIAL" : "NOT_SATISFIED");
  if (ai === "CORRECT") return "SATISFIED";
  if (ai === "PARTIAL") return "PARTIAL";
  if (ai === "WRONG" || ai === "IGNORED") return "NOT_SATISFIED";
  return "CANNOT_VERIFY";
}

const normText = s => String(s ?? "").normalize("NFKC").toLowerCase()
  .replace(/[‘’“”"'`]/g, "").replace(/[.…]{2,}|…/g, " ").replace(/\s+/g, " ").trim();
const normRole = s => {
  const v = String(s ?? "").trim().toLowerCase();
  if (["a", "agent", "dcs", "collector"].includes(v)) return "agent";
  if (["c", "s", "customer", "user", "borrower", "receiver"].includes(v)) return "customer";
  return v;
};
function getPath(obj, path) {
  const parts = String(path ?? "").split(".").filter(Boolean);
  let cur = obj;
  for (const p of parts) {
    if (cur === null || typeof cur !== "object" || !(p in cur)) return { found: false };
    cur = cur[p];
  }
  return parts.length ? { found: true, value: cur } : { found: false };
}

/**
 * Check one evidence item against the real source. Returns a copy with
 * {verified:boolean, check:string} and corrected segment/speaker/timestamp.
 */
export function verifyEvidence(ev, { transcript, crm, aiResultText }) {
  const out = { ...ev, verified: false, check: "" };
  if (ev.type === "absence") {
    out.verified = !!(ev.note && String(ev.note).trim());
    out.check = out.verified ? "absence claim (nothing to quote)" : "absence claim without an explanation";
    return out;
  }
  if (ev.type === "transcript") {
    const q = normText(ev.quote);
    if (q.length < 3) { out.check = "quote is empty or too short"; return out; }
    const at = Number.isInteger(ev.segment) ? transcript[ev.segment] : null;
    let seg = at && normText(at.text).includes(q) ? at : null;
    if (!seg) seg = transcript.find(s => normText(s.text).includes(q)) || null;
    if (!seg) { out.check = "quote not found in the transcript"; return out; }
    out.verified = true;
    const notes = [];
    if (at && seg !== at) notes.push(`segment corrected ${ev.segment}→${seg.i}`);
    if (ev.speaker && normRole(ev.speaker) !== normRole(seg.role)) notes.push(`speaker corrected ${ev.speaker}→${seg.role}`);
    if (ev.timestamp && seg.time && String(ev.timestamp).trim() !== String(seg.time).trim()) notes.push(`time corrected ${ev.timestamp}→${seg.time}`);
    out.segment = seg.i; out.speaker = seg.role; out.timestamp = seg.time || null;
    out.check = notes.length ? `found; ${notes.join("; ")}` : "found in transcript";
    return out;
  }
  if (ev.type === "crm") {
    const r = getPath(crm, ev.field);
    if (!r.found) { out.check = `CRM field "${ev.field ?? ""}" does not exist`; return out; }
    if (ev.value !== null && ev.value !== undefined && String(ev.value).trim() !== "") {
      const actual = typeof r.value === "object" ? JSON.stringify(r.value) : String(r.value);
      if (normText(actual) !== normText(ev.value) && !normText(actual).includes(normText(ev.value))) {
        out.check = `CRM value differs (actual: ${actual.slice(0, 80)})`; out.actualValue = actual.slice(0, 200); return out;
      }
    }
    out.verified = true; out.check = "CRM field and value exist";
    return out;
  }
  if (ev.type === "ai_result") {
    const q = normText(ev.quote);
    if (q.length < 2) { out.check = "quote is empty"; return out; }
    out.verified = normText(aiResultText).includes(q);
    out.check = out.verified ? "found in the stored AI result" : "quote not found in the AI result";
    return out;
  }
  out.check = "unknown evidence type";
  return out;
}

/**
 * Turn one raw judge verdict into a final finding. Evidence must verify in the
 * source, else the finding becomes CANNOT_VERIFY (the judge's view is kept).
 */
export function finalizeFinding(v, ctx) {
  const evidence = (v.evidence || []).map(e => verifyEvidence(e, ctx));
  let status = deriveStatus(v.agent_behaviour, v.ai_handling);
  const judgedStatus = status;
  let reason = v.reason || "";
  const failed = evidence.filter(e => !e.verified);
  if (status !== "CANNOT_VERIFY") {
    if (!evidence.length) { status = "CANNOT_VERIFY"; reason = `[No evidence given; judge said ${judgedStatus}] ${reason}`; }
    else if (failed.length) { status = "CANNOT_VERIFY"; reason = `[Evidence not found in source: ${failed.map(e => e.check).join("; ")}; judge said ${judgedStatus}] ${reason}`; }
  }
  const needsCause = status === "PARTIAL" || status === "NOT_SATISFIED";
  const cause = needsCause ? (CAUSES.includes(v.cause) ? v.cause : null) : null;
  return {
    id: v.id, status, judgedStatus, cause,
    causeMissing: needsCause && !cause,
    agentBehaviour: v.agent_behaviour, aiHandling: v.ai_handling,
    reason, evidence, confidence: v.confidence,
    suggestedRewrite: (needsCause || v.cause === "PROMPT_FAULT" || v.cause === "MISSING_POINT") ? (v.suggested_rewrite || null) : null,
    suspected: cause === "PROMPT_FAULT" || cause === "MISSING_POINT"
  };
}

/** Prompt execution % and counts, all in code. */
export function score(findings) {
  const by = Object.fromEntries(STATUSES.map(s => [s, 0]));
  const causes = Object.fromEntries(CAUSES.map(c => [c, 0]));
  let causeMissing = 0;
  for (const f of findings) {
    by[f.status] = (by[f.status] || 0) + 1;
    if (f.cause) causes[f.cause]++;
    else if (f.status === "PARTIAL" || f.status === "NOT_SATISFIED") causeMissing++;
  }
  const denom = by.SATISFIED + by.PARTIAL + by.NOT_SATISFIED;
  const pct = denom ? Math.round(((by.SATISFIED + 0.5 * by.PARTIAL) / denom) * 1000) / 10 : null;
  return { executionPct: pct, counted: denom, excluded: { NOT_APPLICABLE: by.NOT_APPLICABLE, CANNOT_VERIFY: by.CANNOT_VERIFY }, byStatus: by, byCause: causes, causeMissing, total: findings.length };
}
