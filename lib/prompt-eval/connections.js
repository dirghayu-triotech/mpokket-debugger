// In-memory connection registry. The connection string lives only inside the
// MongoClient object; it is never stored, logged or returned. Callers get an
// opaque id bound to the browser session that created it.
import crypto from "node:crypto";
import { MongoClient } from "mongodb";
import { parseMongoUrl, assertHostsAllowed, isLoopback, UserError } from "./mongo-url.js";
import { verifyReadOnly } from "./privileges.js";
import { safeError, logSafe } from "./sanitize.js";

export const IDLE_MS = 30 * 60 * 1000;
const conns = new Map(); // id -> {sessionId, client, db, dbName, lastUsed, info}

export function makeClient(url) {
  return new MongoClient(url, {
    serverSelectionTimeoutMS: 8000, connectTimeoutMS: 8000, socketTimeoutMS: 30000,
    maxPoolSize: 4, retryWrites: false, appName: "ai-engine-lab-readonly", readPreference: "secondaryPreferred"
  });
}

/** Connect, verify read-only, register. Returns public info only. */
export async function connect(sessionId, rawUrl, { env = process.env, clientFactory = makeClient } = {}) {
  if (!sessionId) throw new UserError("NO_SESSION", "Your browser session is missing. Reload the page.", 401);
  const parsed = parseMongoUrl(rawUrl);
  assertHostsAllowed(parsed, env);
  const dbName = dbNameFrom(rawUrl) || env.PE_DEFAULT_DB || "";
  if (!dbName) throw new UserError("URL_NO_DB", "Put the database name in the connection string (…/<database>?…).");
  let client;
  try {
    client = clientFactory(rawUrl);
    await client.connect();
    const info = await verifyReadOnly(client.db("admin"), {
      allowNoAuthLoopback: env.PE_ALLOW_NOAUTH_LOCALHOST === "1",
      loopbackOnly: parsed.hosts.every(h => isLoopback(h.host))
    });
    const id = "conn_" + crypto.randomBytes(16).toString("hex");
    const entry = { id, sessionId, client, db: client.db(dbName), dbName, lastUsed: Date.now(), info };
    conns.set(id, entry);
    client.on?.("serverHeartbeatFailed", () => { entry.unhealthy = true; });
    client.on?.("serverHeartbeatSucceeded", () => { entry.unhealthy = false; });
    return publicInfo(entry);
  } catch (err) {
    if (client) await client.close(true).catch(() => {});
    if (err && typeof err === "object" && err.code && typeof err.message === "string" && !(err instanceof Error)) {
      throw new UserError(err.code, err.message, 403);       // fixed messages from verifyReadOnly
    }
    if (err instanceof UserError) throw err;
    logSafe("connect", err);
    const s = safeError(err, "Could not connect.");
    throw new UserError(s.code, s.message, s.status);
  }
}

function dbNameFrom(url) {
  const m = /^mongodb(?:\+srv)?:\/\/[^/]*\/([^?]*)/i.exec(url.trim());
  try { return m && m[1] ? decodeURIComponent(m[1]) : ""; } catch { return ""; }
}

export function publicInfo(e) {
  return {
    connectionId: e.id, database: e.dbName, mode: e.info.mode,
    users: e.info.users, roles: e.info.roles, actions: e.info.actions,
    idleTimeoutMinutes: IDLE_MS / 60000
  };
}

/** Look up a connection for this session; refreshes the idle timer. */
export function get(sessionId, id) {
  const e = conns.get(String(id || ""));
  if (!e || e.sessionId !== sessionId) throw new UserError("NOT_CONNECTED", "No verified database connection. Connect first.", 409);
  e.lastUsed = Date.now();
  return e;
}

export async function disconnect(sessionId, id) {
  const e = conns.get(String(id || ""));
  if (!e || e.sessionId !== sessionId) return false;
  conns.delete(e.id);
  await e.client.close(true).catch(() => {});
  return true;
}

export async function disconnectSession(sessionId) {
  for (const e of [...conns.values()]) if (e.sessionId === sessionId) await disconnect(sessionId, e.id);
}

export async function sweepIdle(now = Date.now()) {
  for (const e of [...conns.values()]) if (now - e.lastUsed > IDLE_MS) {
    conns.delete(e.id);
    await e.client.close(true).catch(() => {});
  }
}

export async function closeAll() {
  for (const e of [...conns.values()]) await e.client.close(true).catch(() => {});
  conns.clear();
}

export const _size = () => conns.size;
