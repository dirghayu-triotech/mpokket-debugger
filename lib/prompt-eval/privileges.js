// Decide whether a connection is read-only, using ONLY read commands:
//   connectionStatus { showPrivileges: true }   -> the user's actions
//   hostInfo (probe)                             -> is access control enforced?
// Nothing here ever attempts a write.

// Exactly the actions granted by the built-in `read` / `readAnyDatabase` roles (checked on MongoDB 9.0). Anything else
// (insert, update, remove, createIndex, dropCollection, createUser, ...) rejects.
export const READ_ONLY_ACTIONS = new Set([
  "find", "listCollections", "listIndexes", "listSearchIndexes", "collStats", "dbStats",
  "dbHash", "killCursors", "planCacheRead", "changeStream", "listDatabases",
  // Granted by the built-in `read` role since MongoDB 8.2 (time-series raw bucket
  // access). It cannot write by itself: writes still need insert/update/remove.
  "performRawDataOperations"
]);

/**
 * @param {import('mongodb').Db} adminDb  client.db("admin")
 * @param {{allowNoAuthLoopback?: boolean, loopbackOnly?: boolean}} opts
 * @returns {Promise<{ok:true, mode:"verified"|"unverified-local", users:string[], roles:string[], actions:string[], databases:string[]}>}
 * @throws  {{code, message}} plain objects with fixed messages
 */
export async function verifyReadOnly(adminDb, opts = {}) {
  let status;
  try {
    status = await adminDb.command({ connectionStatus: 1, showPrivileges: true });
  } catch {
    throw { code: "PRIVILEGES_UNVERIFIED", message: "Could not read this user's privileges (connectionStatus failed), so the connection was rejected." };
  }
  const info = status?.authInfo;
  if (!info || !Array.isArray(info.authenticatedUsers) || !Array.isArray(info.authenticatedUserPrivileges)) {
    throw { code: "PRIVILEGES_UNVERIFIED", message: "The server did not report privileges, so the connection was rejected." };
  }
  const users = info.authenticatedUsers.map(u => `${u.user}@${u.db}`);
  const roles = (info.authenticatedUserRoles || []).map(r => `${r.role}@${r.db}`);

  if (users.length === 0) {
    // No login: on a server without access control every client can write.
    if (opts.allowNoAuthLoopback && opts.loopbackOnly) {
      return { ok: true, mode: "unverified-local", users, roles, actions: [], databases: [] };
    }
    throw {
      code: "NO_AUTH",
      message: "This connection has no database user, so read-only access cannot be verified. Use a user with only the read role." +
        (opts.loopbackOnly ? " For an unauthenticated local mongod, set PE_ALLOW_NOAUTH_LOCALHOST=1 (local only)." : "")
    };
  }

  const actions = new Set(), databases = new Set(), writeLike = new Set();
  for (const p of info.authenticatedUserPrivileges) {
    const res = p.resource || {};
    if (res.db !== undefined) databases.add(res.db === "" ? "(all databases)" : res.db);
    if (res.cluster) databases.add("(cluster)");
    for (const a of p.actions || []) {
      actions.add(a);
      if (!READ_ONLY_ACTIONS.has(a)) writeLike.add(a);
    }
  }
  if (actions.size === 0) {
    throw { code: "PRIVILEGES_UNVERIFIED", message: "This user has no privileges listed, so read-only access cannot be verified." };
  }
  if (writeLike.size) {
    const FIRST = ["insert", "update", "remove", "dropDatabase", "dropCollection", "createCollection", "createIndex", "createUser", "grantRole", "dbAdmin"];
    const rank = a => { const i = FIRST.indexOf(a); return i === -1 ? FIRST.length : i; };
    const list = [...writeLike].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    throw {
      code: "NOT_READ_ONLY",
      message: `Rejected: this user can do more than read (${list.slice(0, 8).join(", ")}${list.length > 8 ? `, and ${list.length - 8} more` : ""}). Use a user with only the read role.`
    };
  }

  // Access control enforced? A read-only user has no "hostInfo" action, so on a
  // server that enforces access control this read command must be refused.
  if (!actions.has("hostInfo")) {
    let probeSucceeded = false;
    try { await adminDb.command({ hostInfo: 1 }); probeSucceeded = true; } catch { /* expected: Unauthorized */ }
    if (probeSucceeded) {
      if (opts.allowNoAuthLoopback && opts.loopbackOnly) {
        return { ok: true, mode: "unverified-local", users, roles, actions: [...actions].sort(), databases: [...databases] };
      }
      throw { code: "AUTH_NOT_ENFORCED", message: "Rejected: the server does not enforce access control, so this user could still write. Enable authorization on the server." };
    }
  }
  return { ok: true, mode: "verified", users, roles, actions: [...actions].sort(), databases: [...databases] };
}
