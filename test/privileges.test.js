import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { verifyReadOnly } from "../lib/prompt-eval/privileges.js";
import * as connections from "../lib/prompt-eval/connections.js";
import { mongodAvailable, startMongod } from "./helpers/mongod.js";

// ---- unit: a fake admin db that answers connectionStatus / hostInfo ----
const fakeAdmin = ({ users = [{ user: "u", db: "admin" }], privileges, hostInfoAllowed = false, statusThrows = false }) => {
  const calls = [];
  return {
    calls,
    async command(cmd) {
      calls.push(Object.keys(cmd)[0]);
      if (cmd.connectionStatus) {
        if (statusThrows) throw new Error("boom");
        return { authInfo: { authenticatedUsers: users, authenticatedUserRoles: [], authenticatedUserPrivileges: privileges } };
      }
      if (cmd.hostInfo) { if (hostInfoAllowed) return { system: {} }; const e = new Error("not authorized"); e.code = 13; throw e; }
      throw new Error("unexpected command " + JSON.stringify(cmd));
    }
  };
};
const priv = (...actions) => [{ resource: { db: "labtest", collection: "" }, actions }];

describe("verifyReadOnly (unit)", () => {
  test("accepts a user with only read actions", async () => {
    const r = await verifyReadOnly(fakeAdmin({ privileges: priv("find", "listCollections", "listIndexes", "collStats", "dbStats", "killCursors") }));
    assert.equal(r.mode, "verified");
  });
  for (const a of ["insert", "update", "remove", "createIndex", "dropCollection", "createCollection", "renameCollectionSameDB", "createUser", "grantRole", "dropDatabase", "compact", "shutdown"]) {
    test(`rejects a user that can ${a}`, async () => {
      await assert.rejects(verifyReadOnly(fakeAdmin({ privileges: priv("find", a) })), e => e.code === "NOT_READ_ONLY" && e.message.includes(a));
    });
  }
  test("rejects when privileges cannot be read", async () => {
    await assert.rejects(verifyReadOnly(fakeAdmin({ privileges: [], statusThrows: true })), e => e.code === "PRIVILEGES_UNVERIFIED");
  });
  test("rejects a user with an empty privilege list", async () => {
    await assert.rejects(verifyReadOnly(fakeAdmin({ privileges: [] })), e => e.code === "PRIVILEGES_UNVERIFIED");
  });
  test("rejects an unauthenticated connection by default", async () => {
    await assert.rejects(verifyReadOnly(fakeAdmin({ users: [], privileges: [] }), { loopbackOnly: true }), e => e.code === "NO_AUTH");
  });
  test("unauthenticated loopback is allowed only with the explicit opt-in, marked unverified", async () => {
    const r = await verifyReadOnly(fakeAdmin({ users: [], privileges: [] }), { allowNoAuthLoopback: true, loopbackOnly: true });
    assert.equal(r.mode, "unverified-local");
    await assert.rejects(verifyReadOnly(fakeAdmin({ users: [], privileges: [] }), { allowNoAuthLoopback: true, loopbackOnly: false }), e => e.code === "NO_AUTH");
  });
  test("rejects a read-only user on a server that does not enforce access control", async () => {
    await assert.rejects(verifyReadOnly(fakeAdmin({ privileges: priv("find"), hostInfoAllowed: true })), e => e.code === "AUTH_NOT_ENFORCED");
  });
  test("never sends a write command", async () => {
    const a = fakeAdmin({ privileges: priv("find") });
    await verifyReadOnly(a);
    assert.deepEqual(a.calls.filter(c => !["connectionStatus", "hostInfo"].includes(c)), []);
  });
});

// ---- integration: real mongod with --auth, real users ----
describe("connect() against a real mongod", { skip: !mongodAvailable() && "mongod not installed" }, () => {
  let authd, noauthd;
  const env = { PE_ALLOWED_HOSTS: "127.0.0.1" };
  before(async () => { authd = await startMongod({ auth: true }); noauthd = await startMongod({ auth: false }); });
  after(async () => { await connections.closeAll(); await authd?.stop(); await noauthd?.stop(); });

  test("read-only user connects and is verified", async () => {
    const info = await connections.connect("s1", authd.users.reader, { env });
    assert.equal(info.mode, "verified");
    assert.equal(info.database, "labtest");
    assert.ok(info.actions.includes("find") && !info.actions.includes("insert"));
    assert.match(info.connectionId, /^conn_[a-f0-9]{32}$/);
  });
  test("read-write user is rejected with a clear message", async () => {
    await assert.rejects(connections.connect("s1", authd.users.writer, { env }), e => e.code === "NOT_READ_ONLY" && /can do more than read/.test(e.message) && /insert/.test(e.message));
  });
  test("dbAdmin user is rejected", async () => {
    await assert.rejects(connections.connect("s1", authd.users.dbadmin, { env }), e => e.code === "NOT_READ_ONLY");
  });
  test("wrong password gives an auth error", async () => {
    await assert.rejects(connections.connect("s1", authd.users.badPassword, { env }), e => e.code === "AUTH_FAILED");
  });
  test("unauthenticated local mongod is rejected by default", async () => {
    await assert.rejects(connections.connect("s1", noauthd.users.noauth, { env }), e => e.code === "NO_AUTH");
  });
  test("unauthenticated local mongod is accepted as unverified only with PE_ALLOW_NOAUTH_LOCALHOST=1", async () => {
    const info = await connections.connect("s1", noauthd.users.noauth, { env: { ...env, PE_ALLOW_NOAUTH_LOCALHOST: "1" } });
    assert.equal(info.mode, "unverified-local");
  });
  test("a read-only user authenticated on a server WITHOUT --auth is rejected (access control not enforced)", async () => {
    // create the same kind of read-only user on the no-auth server, then connect with it
    const { MongoClient } = await import("mongodb");
    const c = new MongoClient(noauthd.adminUrl); await c.connect();
    await c.db("admin").command({ createUser: "ro2", pwd: "ro2Pw-Secret", roles: [{ role: "read", db: "labtest" }] });
    await c.close();
    const url = `mongodb://ro2:ro2Pw-Secret@127.0.0.1:${noauthd.port}/labtest?authSource=admin&directConnection=true`;
    await assert.rejects(connections.connect("s1", url, { env }), e => e.code === "AUTH_NOT_ENFORCED");
  });
  test("host not in PE_ALLOWED_HOSTS is refused before connecting", async () => {
    await assert.rejects(connections.connect("s1", authd.users.reader, { env: { PE_ALLOWED_HOSTS: "db.internal.example" } }), e => e.code === "HOST_NOT_ALLOWED");
  });
  test("only mongodb:// and mongodb+srv:// are accepted", async () => {
    for (const u of ["http://127.0.0.1:27017/x", "postgres://u:p@h/db", "127.0.0.1:27017", ""]) {
      await assert.rejects(connections.connect("s1", u, { env }), e => ["URL_SCHEME", "URL_INVALID"].includes(e.code));
    }
  });
  test("a connection id is bound to its session and closes on disconnect", async () => {
    const info = await connections.connect("sA", authd.users.reader, { env });
    assert.throws(() => connections.get("sB", info.connectionId), e => e.code === "NOT_CONNECTED");
    assert.ok(connections.get("sA", info.connectionId));
    await connections.disconnect("sA", info.connectionId);
    assert.throws(() => connections.get("sA", info.connectionId), e => e.code === "NOT_CONNECTED");
  });
  test("idle connections are closed after 30 minutes", async () => {
    const info = await connections.connect("sIdle", authd.users.reader, { env });
    await connections.sweepIdle(Date.now() + connections.IDLE_MS + 1000);
    assert.throws(() => connections.get("sIdle", info.connectionId), e => e.code === "NOT_CONNECTED");
  });
});
