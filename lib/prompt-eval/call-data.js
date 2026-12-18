// Read-only fetch of one call: transcript, CRM document, stored AI result, prompts.
// Mirrors mpokket-convoze-api controllers/manager-panel/debugger.js (buildDebugPayload)
// without importing or changing it. Only find/findOne/countDocuments are used, each
// with maxTimeMS and a limit, through the `ro()` wrapper below.
import { ObjectId } from "mongodb";
import { UserError } from "./mongo-url.js";

export const QUERY_MS = 10000;
export const MAX_DOCS = 50;

/** The ONLY way this module touches a collection: reads with timeouts and limits. */
export function ro(db) {
  const col = name => db.collection(name);
  return {
    findOne: (name, filter, opts = {}) => col(name).findOne(filter, { ...opts, maxTimeMS: QUERY_MS }),
    find: (name, filter, opts = {}) => col(name).find(filter, { ...opts, maxTimeMS: QUERY_MS, limit: Math.min(opts.limit || MAX_DOCS, MAX_DOCS) }).toArray(),
    count: (name, filter) => col(name).countDocuments(filter, { maxTimeMS: QUERY_MS, limit: MAX_DOCS })
  };
}

const HEX24 = /^[a-f0-9]{24}$/i;
const CALL_ID_RE = /^[A-Za-z0-9._:-]{6,200}$/;
export const norm = s => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
const normNoParens = s => norm(String(s ?? "").replace(/\([^)]*\)/g, ""));

/** Resolve whatever ID the user pasted to a transcription document. */
export async function resolveCall(r, rawId) {
  const id = String(rawId ?? "").trim();
  if (!CALL_ID_RE.test(id)) throw new UserError("INVALID_CALL_ID", "That call ID is not valid. Paste a transcription ID, call-adherence ID, Genesys CallUuid or recording file name.");
  const tried = [];
  if (HEX24.test(id)) {
    const oid = new ObjectId(id);
    let t = await r.findOne("transcriptions", { _id: oid }); tried.push("transcriptions._id");
    if (t) return { transcription: t, matchedBy: "transcription _id" };
    const ca = await r.findOne("calladherences", { _id: oid }, { projection: { transcriptionId: 1 } }); tried.push("calladherences._id");
    if (ca?.transcriptionId) {
      t = await r.findOne("transcriptions", { _id: ca.transcriptionId });
      if (t) return { transcription: t, matchedBy: "call-adherence _id" };
    }
  }
  let t = await r.findOne("transcriptions", { fileBaseName: id }); tried.push("transcriptions.fileBaseName");
  if (t) return { transcription: t, matchedBy: "recording file name" };
  const ca = await r.findOne("calladherences", { callUuid: id }, { projection: { transcriptionId: 1 } }); tried.push("calladherences.callUuid");
  if (ca?.transcriptionId) {
    t = await r.findOne("transcriptions", { _id: ca.transcriptionId });
    if (t) return { transcription: t, matchedBy: "callUuid (call adherence)" };
  }
  const gd = await r.findOne("genesysdialers", { CallUuid: id }, { projection: { RecordingFileName: 1, LocalRecordingFileName: 1 } }); tried.push("genesysdialers.CallUuid");
  for (const f of [gd?.RecordingFileName, gd?.LocalRecordingFileName].filter(Boolean)) {
    t = await r.findOne("transcriptions", { fileBaseName: f });
    if (t) return { transcription: t, matchedBy: "Genesys CallUuid" };
  }
  throw new UserError("CALL_NOT_FOUND", `No call with this ID in this database (looked in ${tried.join(", ")}).`, 404);
}

/** Same parsing as debugger.js parseTranscript: rediarization first, then diarization. */
export function parseTranscript(t) {
  const tryParse = raw => {
    if (!raw) return null;
    let v = raw;
    if (typeof raw === "string") { try { v = JSON.parse(raw); } catch { return null; } }
    return Array.isArray(v) && v.length ? v : null;
  };
  const segs = tryParse(t?.rediarization) || tryParse(t?.diarization);
  if (!segs) return null;
  return segs.map((s, i) => ({
    i,
    role: roleOf(s.role ?? s.speaker),
    time: s.time ?? (Number.isFinite(Number(s.offset)) ? fmtTime(Number(s.offset)) : ""),
    offset: Number.isFinite(Number(s.offset)) ? Number(s.offset) : null,
    text: String(s.text ?? s.transcript ?? "")
  }));
}
const fmtTime = sec => `${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(Math.floor(sec % 60)).padStart(2, "0")}`;
function roleOf(r) {
  const v = String(r ?? "").trim().toLowerCase();
  if (["a", "agent", "dcs", "collector"].includes(v)) return "Agent";
  if (["c", "s", "customer", "user", "borrower", "receiver"].includes(v)) return "Customer";
  return v ? v[0].toUpperCase() + v.slice(1) : "Unknown";
}

/** calladherences.response is a JSON string: [{<param>: {...}, ...}] (sometimes {"result":[...]}). */
export function parseStoredResult(raw) {
  let v = raw;
  if (typeof v === "string") { try { v = JSON.parse(v); } catch { return null; } }
  if (typeof v === "string") { try { v = JSON.parse(v); } catch { return null; } }
  if (v && !Array.isArray(v) && Array.isArray(v.result)) v = v.result;
  const out = {};
  const take = o => { for (const [k, p] of Object.entries(o || {})) if (p && typeof p === "object" && Array.isArray(p.subParameters)) out[k] = p; };
  if (Array.isArray(v)) v.forEach(take); else if (v && typeof v === "object") take(v);
  return Object.keys(out).length ? out : null;
}

export const PROMPT_FIELDS = {
  "CUSTOMER (ACTUAL USER)": "promptActualUser",
  "THIRD PERSON (RELATED)": "promptThirdPartyRelated",
  "THIRD PERSON (UNRELATED)": "promptThirdPartyUnrelated"
};
export function promptFieldFor(speakerType) {
  const s = String(speakerType || "").toUpperCase();
  if (s.includes("UNRELATED")) return "promptThirdPartyUnrelated";
  if (s.includes("RELATED") || s.includes("THIRD")) return "promptThirdPartyRelated";
  return "promptActualUser";
}
export function speakerTypeFromNotes(notes) {
  const m = /Speaker type:\s*([^;\n]+)/i.exec(String(notes || ""));
  return m ? m[1].trim() : "";
}

/** Load everything needed for one call. Throws UserError with a specific code on each gap. */
export async function loadCall(db, rawId) {
  const r = ro(db);
  const { transcription: t, matchedBy } = await resolveCall(r, rawId);
  const transcript = parseTranscript(t);
  if (!transcript) throw new UserError("TRANSCRIPT_MISSING", "This call has no transcript (rediarization and diarization are empty).", 422);

  const [cdl, ca, gd] = await Promise.all([
    r.find("customerdocumentlogs", { transcriptionId: t._id }, { sort: { createdAt: -1 }, limit: 1 }).then(a => a[0] || null),
    r.find("calladherences", { transcriptionId: t._id }, { sort: { updatedAt: -1 }, limit: 1 }).then(a => a[0] || null),
    t.fileBaseName ? r.findOne("genesysdialers", { $or: [{ RecordingFileName: t.fileBaseName }, { LocalRecordingFileName: t.fileBaseName }] },
      { projection: { CallUuid: 1, Category_1: 1, StartTime: 1, Duration: 1, followUp: 1, callSequence: 1, _id: 0 } }) : null
  ]);

  let crm = null, crmSource = "";
  if (cdl?.customerDocument && typeof cdl.customerDocument === "object") { crm = cdl.customerDocument; crmSource = "customerdocumentlogs (the document sent to the engine)"; }
  else if (t.USERID) {
    const raw = await r.findOne("crmdatas", { external_user_id: t.USERID }, { projection: { crm_response: 1 } });
    if (raw?.crm_response) { crm = raw.crm_response; crmSource = "crmdatas.crm_response (raw, not mapped)"; }
  }
  if (!crm) throw new UserError("CRM_MISSING", "No CRM data for this call (no customerdocumentlogs entry and no crmdatas record).", 422);

  const [taxonomy, globalRules] = await Promise.all([
    r.find("qaparametertaxonomies", { isActive: true }, { sort: { parameterIndex: 1 }, limit: 50 }),
    r.findOne("qaglobalrules", {}, { projection: { _id: 0, __v: 0, lastUpdatedBy: 0, createdAt: 0, updatedAt: 0, singletonKey: 0 } })
  ]);
  if (!taxonomy.length) throw new UserError("PROMPTS_MISSING", "No active parameters in qaparametertaxonomies in this database.", 422);

  const stored = ca ? parseStoredResult(ca.response) : null;
  const callSpeaker = stored ? firstSpeakerType(stored) : "";
  const matched = matchParameters(taxonomy, stored, callSpeaker, ca?.updatedAt || ca?.createdAt || null);

  let extracted = ca?.qaExtractedDataPointers ?? null;
  if (typeof extracted === "string") { try { extracted = JSON.parse(extracted); } catch { /* keep string */ } }

  return {
    ids: { transcriptionId: String(t._id), callAdherenceId: ca ? String(ca._id) : null, callUuid: ca?.callUuid || gd?.CallUuid || null, matchedBy },
    callDate: t.callDate || null,
    transcript,
    crm, crmSource,
    campaign: crm.campaign || crm.Campaign || gd?.Category_1 || null,
    durationSeconds: Number(gd?.Duration) > 0 ? Number(gd.Duration) : (Number(crm.duration) || Number(t.callDuration) || null),
    stored: stored ? { source: "stored", usedLlm: ca.usedLlm || null, at: ca.updatedAt || ca.createdAt || null, params: stored } : null,
    extractedDataPointers: extracted,
    speakerType: callSpeaker || null,
    globalRules,
    matched,
    _taxonomyDocs: taxonomy
  };
}

function firstSpeakerType(stored) {
  for (const p of Object.values(stored)) for (const s of p.subParameters || []) {
    const v = speakerTypeFromNotes(s.reason_notes); if (v) return v;
  }
  return "";
}

/** Join taxonomy (the prompts) with the stored result (what the AI said). */
export function matchParameters(taxonomy, stored, callSpeaker, resultAt) {
  const storedNames = stored ? Object.keys(stored) : [];
  const usedStored = new Set();
  const findStored = name => {
    const n = norm(name), np = normNoParens(name);
    const k = storedNames.find(s => norm(s) === n) || storedNames.find(s => normNoParens(s) === np);
    if (k) usedStored.add(k);
    return k ? stored[k] : null;
  };
  const params = taxonomy.map((tp, pi) => {
    const sp = findStored(tp.parameter);
    const subs = (tp.subParameters || []).slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).map((ts, si) => {
      const ss = sp ? (sp.subParameters || []).find(x => norm(x.parameter) === norm(ts.name)) : null;
      const speaker = speakerTypeFromNotes(ss?.reason_notes) || callSpeaker || "CUSTOMER (ACTUAL USER)";
      const field = promptFieldFor(speaker);
      const conditions = (ts.conditions || []).slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).map((tc, ci) => {
        const sc = ss?.conditionResults ? (ss.conditionResults[tc.conditionName] ||
          Object.entries(ss.conditionResults).find(([k]) => norm(k) === norm(tc.conditionName))?.[1]) : null;
        const promptAt = tc.updatedAt ? new Date(tc.updatedAt) : null;
        return {
          key: `P${pi + 1}.S${si + 1}.C${ci + 1}`,
          name: tc.conditionName, definition: tc.conditionDefinition || "",
          promptField: field, prompt: String(tc[field] ?? ""),
          variants: Object.fromEntries(Object.values(PROMPT_FIELDS).map(f => [f, String(tc[f] ?? "")])),
          promptUpdatedAt: promptAt,
          promptChangedAfterResult: !!(promptAt && resultAt && promptAt > new Date(resultAt)),
          stored: sc ? { status: sc.status ?? null, evidence: sc.evidence ?? null, reason: sc.reason ?? null, reason_notes: sc.reason_notes ?? null, timeStamp: sc.timeStamp ?? null } : null
        };
      });
      return { key: `P${pi + 1}.S${si + 1}`, name: ts.name, speakerType: speaker, stored: ss ? { status: ss.status ?? null, reason: ss.reason ?? null } : null, conditions };
    });
    return { key: `P${pi + 1}`, name: tp.parameter, stored: sp ? { overallStatus: sp.overallStatus ?? null, overAllIssueFlagged: sp.overAllIssueFlagged ?? null } : null, subs };
  });
  return { params, unmatchedStoredParameters: storedNames.filter(n => !usedStored.has(n)) };
}
