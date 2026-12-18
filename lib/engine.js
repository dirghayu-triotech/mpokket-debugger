// Node port of local-dev/scripts/ai-engine-viewer.py: the AI Engine features the
// page already uses (taxonomy, health, own model & key via a private engine, proxy).
// The engine sends no CORS headers, so the page and engine must share this origin.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

export function createEngine({ root, port, env = process.env }) {
  const ENGINE_DIR = path.join(root, "mpokket-aiengine");
  const LEGENDS_FILE = path.join(ENGINE_DIR, "app", "qav2", "convoze-legends.json");
  const ENGINE_URL = (env.AI_ENGINE_URL || "http://127.0.0.1:4001").replace(/\/$/, "");
  const TAXONOMY_URL = env.QA_V2_TAXONOMY_URL || "https://mpokket.convoze.com/apis/super-admin-panel/qa-parameter-taxonomy/external-json";
  const PRIVATE_PORT = Number(env.LAB_ENGINE_PORT || 4013);
  const PRIVATE_URL = `http://127.0.0.1:${PRIVATE_PORT}`;
  const LOG_FILE = path.join(root, "local-dev", "ai-engine-private-lab.log");
  const TRACE_APP_DIR = path.join(root, "local-dev", "ai-engine-lab", "py"); // lab_trace_asgi.py wraps the engine's app
  const ENGINE_TIMEOUT_MS = 900 * 1000;
  const ALLOWED_SHAPES = new Set(["chatCompletions", "responses", "anthropicMessages"]);
  const ALLOWED_MODELS = new Set(["gpt-4.1-mini", "gpt-4.1-mini-v2", "gpt-5.6-sol", "gpt-5.6-luna", "gpt-5.6-luna-v2", "gpt-6-luna", "claude-haiku-5-5"]);

  const CRED_TOKEN = crypto.randomBytes(32).toString("base64url"); // shared only with the private engine
  const CREDENTIALS = new Map();                                    // memory only
  let proc = null, starting = null;

  const healthy = async url => {
    try { const r = await fetch(url + "/health", { signal: AbortSignal.timeout(3000) }); return r.ok; } catch { return false; }
  };

  async function ensurePrivateEngine() {
    if (proc && proc.exitCode === null && await healthy(PRIVATE_URL)) return;
    if (starting) return starting;
    starting = (async () => {
      if (proc && proc.exitCode === null) proc.kill("SIGTERM");
      const venv = path.join(ENGINE_DIR, ".venv", "bin", "uvicorn");
      const [cmd, args] = fs.existsSync(venv) ? [venv, []] : ["python3", ["-m", "uvicorn"]];
      const log = fs.openSync(LOG_FILE, "a");
      console.error(`[lab] starting private engine on ${PRIVATE_URL}`);
      proc = spawn(cmd, [...args, "lab_trace_asgi:app", "--app-dir", TRACE_APP_DIR, "--host", "127.0.0.1", "--port", String(PRIVATE_PORT)], {
        cwd: ENGINE_DIR,
        env: { ...env, LLM_CREDENTIAL_SERVICE_URL: `http://127.0.0.1:${port}/llm-credential`, LLM_CREDENTIAL_SERVICE_AUTH_TOKEN: CRED_TOKEN },
        stdio: ["ignore", log, log]
      });
      const deadline = Date.now() + 90000;
      while (Date.now() < deadline) {
        if (proc.exitCode !== null) throw new Error("The private engine exited during start; see local-dev/ai-engine-private-lab.log");
        if (await healthy(PRIVATE_URL)) return;
        await new Promise(r => setTimeout(r, 500));
      }
      throw new Error("The private engine did not become healthy in 90 s; see local-dev/ai-engine-private-lab.log");
    })().finally(() => { starting = null; });
    return starting;
  }

  function stop() {
    if (proc && proc.exitCode === null) { proc.kill("SIGTERM"); setTimeout(() => proc && proc.exitCode === null && proc.kill("SIGKILL"), 10000).unref(); }
  }

  function registerCredential(data) {
    const model = String(data?.model || "").trim(), endpoint = String(data?.endpoint || "").trim();
    const apiKey = String(data?.apiKey || "").trim(), shape = String(data?.shape || "").trim();
    if (!ALLOWED_MODELS.has(model)) return { status: 400, body: { error: `engine model must be one of ${[...ALLOWED_MODELS].sort().join(", ")}` } };
    if (!ALLOWED_SHAPES.has(shape)) return { status: 400, body: { error: `API shape must be one of ${[...ALLOWED_SHAPES].sort().join(", ")}` } };
    if (!/^https?:\/\//.test(endpoint) || !apiKey) return { status: 400, body: { error: "endpoint (http/https URL) and API key are required" } };
    const id = "viewer-" + crypto.randomBytes(12).toString("hex");
    CREDENTIALS.set(id, { model, endpoint, apiKey, shape });
    return { status: 200, body: { id } };
  }

  /** Engine's llmObjectId lookup. 4xx (never 5xx) so it never falls back to production. */
  function credentialLookup(id, authHeader) {
    if (authHeader !== `Bearer ${CRED_TOKEN}`) return { status: 401, body: { error: true, message: "unauthorized" } };
    const c = CREDENTIALS.get(decodeURIComponent(id));
    if (!c) return { status: 404, body: { error: true, message: "unknown credential id" } };
    return { status: 200, body: { status: { code: 200 }, error: false, data: c } };
  }

  async function taxonomy() {
    try {
      const r = await fetch(TAXONOMY_URL, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(10000) });
      if (r.ok) return { source: "live", data: await r.json() };
    } catch { /* fall back like the engine */ }
    return { source: "file", data: JSON.parse(fs.readFileSync(LEGENDS_FILE, "utf8")) };
  }

  /** Proxy to the shared engine, or to the private (traceable) one when llmObjectId or _labTrace is present.
   *  `_labTrace: true` is removed from the body and sent as the x-lab-trace header; the private engine
   *  then adds `_labTrace` (every pipeline step) to its JSON response. */
  async function proxy(method, p, bodyBuf) {
    let base = ENGINE_URL;
    const headers = { "Content-Type": "application/json" };
    if (method === "POST") {
      let payload = null; try { payload = JSON.parse(bodyBuf?.toString("utf8") || "{}"); } catch { /* engine will reject */ }
      const wantTrace = !!(payload && payload._labTrace === true);
      if (payload && "_labTrace" in payload) { delete payload._labTrace; bodyBuf = Buffer.from(JSON.stringify(payload)); }
      if (payload && payload.llmObjectId && !CREDENTIALS.has(payload.llmObjectId)) return { status: 400, type: "application/json", body: Buffer.from(JSON.stringify({ error: "Model credential expired (server restarted). Run again." })) };
      if (payload && (payload.llmObjectId || wantTrace)) {
        try { await ensurePrivateEngine(); } catch (e) { return { status: 502, type: "application/json", body: Buffer.from(JSON.stringify({ error: e.message })) }; }
        base = PRIVATE_URL;
        if (wantTrace) headers["x-lab-trace"] = "1";
      }
    }
    try {
      const r = await fetch(base + p, { method, headers, body: method === "POST" ? bodyBuf : undefined, signal: AbortSignal.timeout(ENGINE_TIMEOUT_MS) });
      return { status: r.status, type: r.headers.get("content-type") || "application/json", body: Buffer.from(await r.arrayBuffer()) };
    } catch {
      return { status: 502, type: "application/json", body: Buffer.from(JSON.stringify({ error: `AI Engine not reachable at ${base}` })) };
    }
  }

  /** Re-run the engine for one call with the judge's saved model; nothing is saved (no call_uuid). */
  async function rerun(call, cred) {
    const reg = registerCredential(cred);
    if (reg.status !== 200) throw Object.assign(new Error(reg.body.error), { name: "RerunError" });
    const payload = {
      transcript: call.transcript.map(s => ({ role: s.role, time: s.time, text: s.text })),
      customerDocument: call.crm, model: cred.model, llmObjectId: reg.body.id, force_refresh: true, use_cache: false
    };
    if (call.campaign) payload.Campaign = call.campaign;
    if (call.durationSeconds) payload.Duration = call.durationSeconds;
    try {
      const r = await proxy("POST", "/api/qa-parameter-result-v2", Buffer.from(JSON.stringify(payload)));
      const body = JSON.parse(r.body.toString("utf8") || "{}");
      if (r.status !== 200) throw Object.assign(new Error(`Engine re-run failed (HTTP ${r.status}): ${String(body.error || body.detail || "").slice(0, 200)}`), { name: "RerunError" });
      return body;
    } finally { CREDENTIALS.delete(reg.body.id); }
  }

  return {
    ENGINE_URL, PRIVATE_URL, ALLOWED_MODELS,
    status: () => ({ privateEngine: !!(proc && proc.exitCode === null), privateEngineUrl: PRIVATE_URL, credentials: CREDENTIALS.size }),
    registerCredential, credentialLookup, taxonomy, proxy, rerun, stop
  };
}
