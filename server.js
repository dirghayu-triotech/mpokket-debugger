// AI Engine Lab: a LOCAL-ONLY debugging tool.
//   /           the page (condition validator, DPD bucket logic, prompt evaluation)
//   /taxonomy, /health, /viewer/*, /llm-credential/*, /api/*   AI Engine features (from the Python viewer)
//   /pe/*       prompt-level evaluation and QA disagreement checks against a read-only MongoDB connection
//               (/pe/connect, /pe/preview, /pe/call-input, /pe/run, /pe/variance, /pe/job/:id, /pe/runs, /pe/reference-rules, /pe/rule-check)
// Binds to 127.0.0.1 only. Never logs request bodies or query strings.
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createEngine } from "./lib/engine.js";
import * as connections from "./lib/prompt-eval/connections.js";
import { preview, callInput, startRun, startVarianceRun, startRuleCheck, getJob, publicJob, listRuns, readRun } from "./lib/prompt-eval/runner.js";
import { UserError } from "./lib/prompt-eval/mongo-url.js";
import { safeError, logSafe } from "./lib/prompt-eval/sanitize.js";
import { REFERENCE_RULES } from "./lib/prompt-eval/reference-rules.js";

const APP_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(APP_DIR, "..", "..");            // .../Convoze
loadDotEnv(path.join(APP_DIR, ".env"));

export function createServer({ env = process.env, port = Number(env.LAB_PORT || 4010), dataDir = path.join(APP_DIR, "data"), llm, engine, engineDir = path.join(ROOT, "mpokket-aiengine") } = {}) {
  engine = engine || createEngine({ root: ROOT, port, env });
  const PAGE = path.join(APP_DIR, "public", "index.html");
  const sessions = new Map(); // sid -> lastSeen
  const okHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);

  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    const urlPath = (req.url || "/").split("?")[0];
    res.on("finish", () => { if (!/^\/pe\/job\//.test(urlPath)) console.error(`[lab] ${req.method} ${urlPath} ${res.statusCode} ${Date.now() - started}ms`); });
    try {
      // DNS-rebinding and cross-site protection for a loopback service.
      if (!okHosts.has(String(req.headers.host || ""))) return send(res, 421, { error: "Wrong host. Open http://127.0.0.1:" + port + "/" });
      if (req.method === "POST" && req.headers.origin && !okHosts.has(req.headers.origin.replace(/^https?:\/\//, ""))) return send(res, 403, { error: "Cross-origin request refused." });
      const sid = session(req, res, sessions);

      if (req.method === "GET" && (urlPath === "/" || urlPath === "/index.html")) {
        if (!fs.existsSync(PAGE)) return send(res, 404, { error: "Page not built. Run: npm run build" });
        return sendRaw(res, 200, "text/html; charset=utf-8", fs.readFileSync(PAGE), {
          "Content-Security-Policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
        });
      }

      // ---- AI Engine features (unchanged behaviour from the Python viewer) ----
      if (req.method === "GET" && urlPath === "/taxonomy") { const t = await engine.taxonomy(); return send(res, 200, t.data, { "X-Taxonomy-Source": t.source }); }
      if (req.method === "GET" && urlPath === "/health") { const r = await engine.proxy("GET", "/health"); return sendRaw(res, r.status, r.type, r.body); }
      if (req.method === "GET" && urlPath === "/viewer/status") return send(res, 200, engine.status());
      if (req.method === "GET" && urlPath.startsWith("/llm-credential/")) { const r = engine.credentialLookup(urlPath.slice(16), req.headers.authorization || ""); return send(res, r.status, r.body); }
      if (req.method === "POST" && urlPath === "/viewer/credential") { const r = engine.registerCredential(await readJson(req, 64 * 1024)); return send(res, r.status, r.body); }
      if (req.method === "POST" && urlPath.startsWith("/api/")) { const r = await engine.proxy("POST", urlPath, await readBody(req, 20 * 1024 * 1024)); return sendRaw(res, r.status, r.type, r.body); }

      // ---- Prompt evaluation ----
      if (urlPath === "/pe/config" && req.method === "GET") {
        return send(res, 200, { allowedHosts: String(env.PE_ALLOWED_HOSTS ?? "127.0.0.1,localhost,::1"), allowNoAuthLocalhost: env.PE_ALLOW_NOAUTH_LOCALHOST === "1", idleMinutes: connections.IDLE_MS / 60000, engineModels: [...engine.ALLOWED_MODELS] });
      }
      if (urlPath === "/pe/reference-rules" && req.method === "GET") return send(res, 200, REFERENCE_RULES);
      if (urlPath === "/pe/connect" && req.method === "POST") {
        const body = await readJson(req, 16 * 1024);
        const info = await connections.connect(sid, body.url, { env });
        return send(res, 200, info);
      }
      if (urlPath === "/pe/disconnect" && req.method === "POST") {
        const body = await readJson(req, 4 * 1024);
        await connections.disconnect(sid, body.connectionId);
        return send(res, 200, { ok: true });
      }
      if (urlPath === "/pe/logout" && req.method === "POST") {
        await connections.disconnectSession(sid);
        sessions.delete(sid);
        return send(res, 200, { ok: true }, { "Set-Cookie": "lab_sid=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0" });
      }
      if (urlPath === "/pe/status" && req.method === "POST") {
        const body = await readJson(req, 4 * 1024);
        const c = connections.get(sid, body.connectionId);
        return send(res, 200, connections.publicInfo(c));
      }
      if (urlPath === "/pe/preview" && req.method === "POST") {
        const body = await readJson(req, 16 * 1024);
        const c = connections.get(sid, body.connectionId);
        return send(res, 200, await preview(c, body.callId));
      }
      if (urlPath === "/pe/call-input" && req.method === "POST") {
        const body = await readJson(req, 16 * 1024);
        const c = connections.get(sid, body.connectionId);
        return send(res, 200, await callInput(c, body.callId));
      }
      if (urlPath === "/pe/run" && req.method === "POST") {
        const body = await readJson(req, 64 * 1024);
        const c = connections.get(sid, body.connectionId);
        const judge = validateJudge(body.judge);
        const rerun = body.allowRerun ? async call => {
          if (!engine.ALLOWED_MODELS.has(body.judge.engineModel)) throw new UserError("RERUN_FAILED", `To re-run, the saved model's engine model must be one of: ${[...engine.ALLOWED_MODELS].join(", ")}.`, 400);
          try { return await engine.rerun(call, { model: body.judge.engineModel, endpoint: judge.endpoint, apiKey: judge.apiKey, shape: judge.shape }); }
          catch (e) { throw new UserError("RERUN_FAILED", String(e.message || "Engine re-run failed.").slice(0, 300), 502); }
        } : null;
        const job = startRun({ sessionId: sid, conn: c, callId: body.callId, judge: { ...judge, engineModel: body.judge.engineModel }, rerun, onlyParams: Array.isArray(body.onlyParams) ? body.onlyParams.map(String) : null, llm, dataDir });
        return send(res, 202, publicJob(job));
      }
      if (urlPath === "/pe/variance" && req.method === "POST") {
        const body = await readJson(req, 128 * 1024);
        const c = connections.get(sid, body.connectionId);
        const judge = validateJudge(body.judge);
        const job = await startVarianceRun({ sessionId: sid, conn: c, callId: body.callId, items: body.items, judge, llm, dataDir, engineDir });
        return send(res, 202, publicJob(job));
      }
      if (urlPath === "/pe/rule-check" && req.method === "POST") {
        const body = await readJson(req, 16 * 1024);
        const c = connections.get(sid, body.connectionId);
        const job = await startRuleCheck({ sessionId: sid, conn: c, callId: body.callId, judge: validateJudge(body.judge), llm, dataDir });
        return send(res, 202, publicJob(job));
      }
      if (urlPath.startsWith("/pe/job/") && req.method === "GET") {
        const j = getJob(sid, urlPath.slice(8));
        return send(res, 200, { ...publicJob(j), result: j.state === "done" ? j.result : null });
      }
      if (urlPath === "/pe/runs" && req.method === "GET") return send(res, 200, { runs: listRuns(dataDir) });
      if (urlPath.startsWith("/pe/runs/") && req.method === "GET") {
        const r = readRun(dataDir, decodeURIComponent(urlPath.slice(9)).replace(/[^\w]/g, ""));
        return r ? send(res, 200, r) : send(res, 404, { code: "RUN_NOT_FOUND", error: "Run not found in data/runs.jsonl." });
      }
      return send(res, 404, { error: "not found" });
    } catch (err) {
      if (!(err instanceof UserError)) logSafe(`${req.method} ${urlPath}`, err);
      const s = safeError(err, "The request failed.");
      return send(res, s.status, { code: s.code, error: s.message });
    }
  });

  const sweeper = setInterval(() => {
    connections.sweepIdle().catch(() => {});
    for (const [sid, seen] of sessions) if (Date.now() - seen > 12 * 3600 * 1000) { sessions.delete(sid); connections.disconnectSession(sid).catch(() => {}); }
  }, 60 * 1000);
  sweeper.unref();
  server.on("close", () => { clearInterval(sweeper); connections.closeAll().catch(() => {}); engine.stop(); });
  return server;
}

function validateJudge(j) {
  if (!j || typeof j !== "object") throw new UserError("JUDGE_MISSING", "Choose a judge model and key.");
  const shape = String(j.shape || ""), endpoint = String(j.endpoint || "").trim(), apiKey = String(j.apiKey || "").trim(), model = String(j.model || "").trim();
  if (!["anthropicMessages", "chatCompletions", "responses"].includes(shape)) throw new UserError("JUDGE_INVALID", "The judge API shape is not valid.");
  if (!/^https:\/\//.test(endpoint) && !/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(endpoint)) throw new UserError("JUDGE_INVALID", "The judge endpoint must be an https:// URL.");
  if (!apiKey) throw new UserError("JUDGE_INVALID", "The judge model has no API key.");
  if (!model) throw new UserError("JUDGE_INVALID", "Enter the judge model name.");
  const effort = ["low", "medium", "high", "xhigh", "max"].includes(j.effort) ? j.effort : null;
  return { shape, endpoint, apiKey, model, effort };
}

function session(req, res, sessions) {
  const m = /(?:^|;\s*)lab_sid=([a-f0-9]{48})/.exec(req.headers.cookie || "");
  let sid = m && sessions.has(m[1]) ? m[1] : null;
  if (!sid) {
    sid = crypto.randomBytes(24).toString("hex");
    res.setHeader("Set-Cookie", `lab_sid=${sid}; Path=/; HttpOnly; SameSite=Strict`);
  }
  sessions.set(sid, Date.now());
  return sid;
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on("data", c => { size += c.length; if (size > limit) { reject(new UserError("TOO_LARGE", "Request body is too large.", 413)); req.destroy(); } else chunks.push(c); });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}
async function readJson(req, limit) {
  const b = await readBody(req, limit);
  try { const v = JSON.parse(b.toString("utf8") || "{}"); return v && typeof v === "object" ? v : {}; }
  catch { throw new UserError("BAD_JSON", "Request body is not valid JSON."); }
}
const COMMON = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY" };
function sendRaw(res, status, type, body, extra = {}) {
  res.writeHead(status, { ...COMMON, "Content-Type": type, "Content-Length": body.length, ...extra });
  res.end(body);
}
function send(res, status, obj, extra = {}) { sendRaw(res, status, "application/json; charset=utf-8", Buffer.from(JSON.stringify(obj)), extra); }

function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && !line.trim().startsWith("#") && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/\s+#.*$/, "").replace(/^["']|["']$/g, "");
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.LAB_PORT || 4010);
  const server = createServer({ port });
  server.listen(port, "127.0.0.1", () => console.log(`AI Engine Lab: http://127.0.0.1:${port}/   (local only)`));
  const shutdown = () => server.close(() => process.exit(0));
  process.on("SIGINT", shutdown); process.on("SIGTERM", shutdown);
}
