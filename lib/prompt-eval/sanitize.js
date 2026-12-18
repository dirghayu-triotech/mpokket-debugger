// Turn any error into a fixed, safe message. Driver messages can contain the host
// name, user name or the whole connection string, so they are NEVER passed through.
import { UserError } from "./mongo-url.js";

const MONGO_CODES = {
  18: ["AUTH_FAILED", "Authentication failed: check the user name, password and authSource."],
  13: ["UNAUTHORIZED", "The database user is not allowed to run this read."],
  50: ["QUERY_TIMEOUT", "The query took too long and was stopped."],
  8000: ["AUTH_FAILED", "Authentication failed: check the user name, password and authSource."],
  11600: ["DB_CONNECTION_LOST", "The database connection was interrupted. Connect again."],
  11602: ["DB_CONNECTION_LOST", "The database connection was interrupted. Connect again."],
  91: ["DB_CONNECTION_LOST", "The database server is shutting down. Connect again later."],
  189: ["DB_CONNECTION_LOST", "The database primary stepped down. Connect again."]
};

/** Map an error to {code, message, status}. Never includes err.message of driver errors. */
export function safeError(err, fallback = "Something went wrong.") {
  if (err instanceof UserError) return { code: err.code, message: err.message, status: err.status };
  const name = String(err?.name || "");
  const code = err?.code;
  if (MONGO_CODES[code]) { const [c, m] = MONGO_CODES[code]; return { code: c, message: m, status: c === "QUERY_TIMEOUT" ? 504 : 400 }; }
  if (name === "MongoParseError" || name === "MongoInvalidArgumentError" || name === "MongoAPIError")
    return { code: "URL_INVALID", message: "The connection string is not valid.", status: 400 };
  if (name === "MongoServerSelectionError" || name === "MongoTopologyClosedError")
    return { code: "DB_UNREACHABLE", message: "Could not reach the database server (timed out). Check the host, port, network and TLS settings.", status: 502 };
  if (/^MongoNetwork/.test(name) || name === "MongoNotConnectedError" || name === "MongoExpiredSessionError")
    return { code: "DB_CONNECTION_LOST", message: "The database connection was lost. Connect again.", status: 502 };
  if (name === "MongoOperationTimeoutError")
    return { code: "QUERY_TIMEOUT", message: "The query took too long and was stopped.", status: 504 };
  if (/^Mongo/.test(name)) return { code: "DB_ERROR", message: "The database returned an error.", status: 502 };
  return { code: "INTERNAL", message: fallback, status: 500 };
}

/** Remove known secrets from any text that might leave the process (logs, responses). */
export function scrub(text, secrets = []) {
  let out = String(text ?? "");
  for (const s of secrets) if (s) out = out.split(s).join("[redacted]");
  // Belt and braces: any mongodb URL-looking string and any user:pass@ pair.
  out = out.replace(/mongodb(\+srv)?:\/\/[^\s"'<>]+/gi, "[redacted-url]");
  out = out.replace(/\b[^\s:/@"']+:[^\s:/@"']+@/g, "[redacted]@");
  return out;
}

/** Log only a class name and code, never a message. */
export function logSafe(tag, err) {
  const name = String(err?.name || "Error").replace(/[^\w]/g, "");
  const code = err?.code !== undefined ? String(err.code).replace(/[^\w-]/g, "") : "-";
  console.error(`[prompt-eval] ${tag}: ${name} code=${code}`);
}
