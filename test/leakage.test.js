import { test } from "node:test";
import assert from "node:assert/strict";
import { parseMongoUrl, UserError } from "../lib/prompt-eval/mongo-url.js";
import { safeError, scrub, logSafe } from "../lib/prompt-eval/sanitize.js";
import * as connections from "../lib/prompt-eval/connections.js";

const URL1 = "mongodb://alice:S3cr3t-P%40ss@db-prod-7.internal.example:27017/mpokket?authSource=admin";

test("URL parse errors never contain the URL", () => {
  for (const u of ["mongodb://alice:pw@", "mongodb://al ice:pw@h/db", "mongodb://%E0%A4%A:x@h/db", "mongodb+srv://u:p@a,b/db"]) {
    try { parseMongoUrl(u); } catch (e) { assert.ok(e instanceof UserError); assert.ok(!e.message.includes("alice") && !e.message.includes("pw@") && !e.message.includes("a,b")); }
  }
});

test("secrets list covers user, password (raw and encoded) and host", () => {
  const p = parseMongoUrl(URL1);
  for (const s of ["alice", "S3cr3t-P@ss", "S3cr3t-P%40ss", "db-prod-7.internal.example"]) assert.ok(p.secrets.includes(s), s);
});

test("driver errors are mapped to fixed messages", () => {
  const cases = [
    Object.assign(new Error(`connect ECONNREFUSED db-prod-7.internal.example:27017 for ${URL1}`), { name: "MongoServerSelectionError" }),
    Object.assign(new Error(`Authentication failed for alice on ${URL1}`), { name: "MongoServerError", code: 18 }),
    Object.assign(new Error(`Invalid URL ${URL1}`), { name: "MongoParseError" }),
    Object.assign(new Error(`socket closed db-prod-7.internal.example`), { name: "MongoNetworkError" }),
    new Error(`random failure with ${URL1}`)
  ];
  for (const e of cases) {
    const s = safeError(e);
    const text = JSON.stringify(s);
    for (const bad of ["alice", "S3cr3t", "db-prod-7", "mongodb://"]) assert.ok(!text.includes(bad), `${e.name} leaked ${bad}`);
  }
});

test("scrub removes known secrets and any URL-looking text", () => {
  const p = parseMongoUrl(URL1);
  const out = scrub(`failed: ${URL1} user alice host db-prod-7.internal.example; also mongodb+srv://x:y@z/q and bob:pw@host`, p.secrets);
  for (const bad of ["alice", "S3cr3t", "db-prod-7", "mongodb://", "mongodb+srv://", "bob:pw@"]) assert.ok(!out.includes(bad), `scrub left ${bad}: ${out}`);
});

test("logSafe prints only the error class and code", () => {
  const lines = []; const o = console.error; console.error = (...a) => lines.push(a.join(" "));
  try { logSafe("connect", Object.assign(new Error(`bad ${URL1}`), { name: "MongoServerSelectionError", code: "X1" })); }
  finally { console.error = o; }
  assert.equal(lines.length, 1);
  assert.ok(!lines[0].includes("alice") && !lines[0].includes("db-prod-7") && !lines[0].includes("mongodb://"));
});

test("connect() to an unreachable, non-allowed or invalid URL never echoes it", async () => {
  const printed = []; const o = { e: console.error, l: console.log, w: console.warn };
  console.error = console.log = console.warn = (...a) => printed.push(a.join(" "));
  try {
    // host not allowed: refused before any network use
    await assert.rejects(connections.connect("s", URL1, { env: { PE_ALLOWED_HOSTS: "127.0.0.1" } }), e => e.code === "HOST_NOT_ALLOWED" && !e.message.includes("db-prod-7"));
    // allowed but unreachable (closed port on loopback)
    const url = "mongodb://alice:S3cr3t-P%40ss@127.0.0.1:1/mpokket?authSource=admin&serverSelectionTimeoutMS=500";
    const fastClient = u => { const c = connections.makeClient(u); c.options.serverSelectionTimeoutMS = 500; return c; };
    await assert.rejects(connections.connect("s", url, { env: { PE_ALLOWED_HOSTS: "127.0.0.1" }, clientFactory: fastClient }),
      e => ["DB_UNREACHABLE", "DB_CONNECTION_LOST"].includes(e.code) && !/alice|S3cr3t|mongodb:\/\//.test(e.message));
  } finally { console.error = o.e; console.log = o.l; console.warn = o.w; }
  const all = printed.join("\n");
  assert.ok(!/alice|S3cr3t|db-prod-7|mongodb:\/\//.test(all), "something sensitive was printed: " + all);
});
