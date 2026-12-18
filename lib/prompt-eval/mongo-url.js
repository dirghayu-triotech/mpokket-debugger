// Parse and check a MongoDB connection string WITHOUT ever echoing it back.
// Errors thrown from here carry fixed messages only (no part of the URL).

export class UserError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
export const isLoopback = host => LOOPBACK.has(String(host).toLowerCase());

/**
 * Returns { scheme, hosts:[{host,port}], hasCredentials, username, secrets:[...] }.
 * `secrets` lists every substring that must never appear in output (the URL,
 * user name, password, host names). It is used by the sanitizer.
 */
export function parseMongoUrl(raw) {
  if (typeof raw !== "string") throw new UserError("URL_INVALID", "Enter a MongoDB connection string.");
  const url = raw.trim();
  if (!url) throw new UserError("URL_INVALID", "Enter a MongoDB connection string.");
  if (url.length > 4096) throw new UserError("URL_INVALID", "The connection string is too long.");
  if (/[\s<>"`]/.test(url)) throw new UserError("URL_INVALID", "The connection string contains characters that are not allowed.");
  const m = /^(mongodb|mongodb\+srv):\/\/(.*)$/i.exec(url);
  if (!m) throw new UserError("URL_SCHEME", "Only mongodb:// and mongodb+srv:// connection strings are accepted.");
  const scheme = m[1].toLowerCase();
  let rest = m[2];
  const slash = rest.search(/[/?]/);
  const authority = slash === -1 ? rest : rest.slice(0, slash);
  const at = authority.lastIndexOf("@");
  const userinfo = at === -1 ? "" : authority.slice(0, at);
  const hostPart = at === -1 ? authority : authority.slice(at + 1);
  if (!hostPart) throw new UserError("URL_INVALID", "The connection string has no host.");
  const hosts = hostPart.split(",").map(h => {
    const hm = /^(\[[^\]]+\]|[^:]+)(?::(\d{1,5}))?$/.exec(h.trim());
    if (!hm) throw new UserError("URL_INVALID", "The connection string has a host that is not valid.");
    return { host: hm[1].toLowerCase(), port: hm[2] ? Number(hm[2]) : (scheme === "mongodb" ? 27017 : null) };
  });
  if (scheme === "mongodb+srv" && hosts.length !== 1) throw new UserError("URL_INVALID", "A mongodb+srv:// string must have exactly one host.");
  let username = "", password = "";
  if (userinfo) {
    const c = userinfo.indexOf(":");
    try {
      username = decodeURIComponent(c === -1 ? userinfo : userinfo.slice(0, c));
      password = c === -1 ? "" : decodeURIComponent(userinfo.slice(c + 1));
    } catch {
      throw new UserError("URL_INVALID", "The user name or password in the connection string is not URL-encoded correctly.");
    }
  }
  const secrets = [url, userinfo, username, password, encodeURIComponent(password), hostPart, ...hosts.map(h => h.host.replace(/^\[|\]$/g, ""))]
    .filter(s => s && s.length >= 3);
  return { scheme, hosts, hasCredentials: !!username, username, secrets: [...new Set(secrets)].sort((a, b) => b.length - a.length) };
}

/** PE_ALLOWED_HOSTS="127.0.0.1,localhost,*.mongodb.net" — exact names or *.suffix. */
export function allowedHostPatterns(env = process.env) {
  return String(env.PE_ALLOWED_HOSTS ?? "127.0.0.1,localhost,::1")
    .split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
}
export function hostAllowed(host, patterns) {
  const h = String(host).toLowerCase().replace(/^\[|\]$/g, "");
  return patterns.some(p => {
    const q = p.replace(/^\[|\]$/g, "");
    if (q.startsWith("*.")) return h.endsWith(q.slice(1)) && h.length > q.length - 1;
    return h === q;
  });
}
export function assertHostsAllowed(parsed, env = process.env) {
  const patterns = allowedHostPatterns(env);
  const bad = parsed.hosts.filter(h => !hostAllowed(h.host, patterns));
  if (bad.length) {
    throw new UserError("HOST_NOT_ALLOWED",
      `This host is not in the allowed list. Add it to PE_ALLOWED_HOSTS in local-dev/ai-engine-lab/.env (now: ${patterns.join(", ") || "empty"}).`, 403);
  }
}
