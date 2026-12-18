// Call the judge model with a JSON schema and return the raw JSON text.
// Claude (shape "anthropicMessages") goes through the official Anthropic SDK with
// structured outputs (output_config.format). OpenAI-style shapes use plain HTTP,
// the same way mpokket-aiengine calls them. Keys stay in memory for the call only.
import Anthropic from "@anthropic-ai/sdk";

export class LlmError extends Error {
  constructor(message, { retryable = false, status = null } = {}) { super(message); this.retryable = retryable; this.status = status; }
}

const isAzure = host => /\.(openai|cognitiveservices|services\.ai)\.azure\.com$/i.test(host);

/** "https://x/anthropic/v1/messages" -> "https://x/anthropic" (the SDK appends /v1/messages). */
export function anthropicBaseURL(endpoint) {
  const u = new URL(endpoint);
  u.pathname = u.pathname.replace(/\/+$/, "").replace(/\/v1\/messages$/, "").replace(/\/v1$/, "");
  return u.toString().replace(/\/+$/, "");
}

/**
 * @param {{shape:string, endpoint:string, apiKey:string, model:string, effort?:string}} judge
 * @param {{system:Array<{text:string, cache?:boolean}>, user:string, schema:object, schemaName:string, maxTokens?:number}} req
 * @returns {Promise<{text:string, usage:object|null, model:string}>}
 */
export async function callJudge(judge, req) {
  if (judge.shape === "anthropicMessages") return callClaude(judge, req);
  if (judge.shape === "chatCompletions") return callChat(judge, req);
  if (judge.shape === "responses") return callResponses(judge, req);
  throw new LlmError(`Unknown API shape "${judge.shape}".`);
}

async function callClaude(judge, req) {
  const host = new URL(judge.endpoint).hostname;
  const client = new Anthropic({ apiKey: judge.apiKey, baseURL: anthropicBaseURL(judge.endpoint), maxRetries: 2, timeout: 15 * 60 * 1000 });
  const params = {
    model: judge.model,
    max_tokens: req.maxTokens || 64000,
    // Rules first, then the call data with a cache breakpoint: the same call data is
    // reused for every parameter of the run, so later parameters read it from cache.
    system: req.system.map(b => b.cache ? { type: "text", text: b.text, cache_control: { type: "ephemeral" } } : { type: "text", text: b.text }),
    messages: [{ role: "user", content: req.user }],
    output_config: { format: { type: "json_schema", schema: req.schema }, ...(judge.effort ? { effort: judge.effort } : {}) }
  };
  // Server-side refusal fallback: first-party API only (not on Azure/Foundry).
  const useFallback = host === "api.anthropic.com" && /^claude-(opus-5-5|sonnet-5-5|opus-5|fable-5)/.test(judge.model);
  let msg;
  try {
    msg = useFallback
      ? await client.beta.messages.stream({ ...params, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" }).finalMessage()
      : await client.messages.stream(params).finalMessage();
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) throw new LlmError("The judge model rejected the API key (401).", { status: 401 });
    if (err instanceof Anthropic.PermissionDeniedError) throw new LlmError("The judge API key is not allowed to use this model (403).", { status: 403 });
    if (err instanceof Anthropic.NotFoundError) throw new LlmError("Judge endpoint or model not found (404). Check the endpoint and model name.", { status: 404 });
    if (err instanceof Anthropic.RateLimitError) throw new LlmError("The judge model is rate limited (429). Try again later.", { status: 429, retryable: true });
    if (err instanceof Anthropic.BadRequestError) throw new LlmError(`The judge model rejected the request (400): ${String(err.message).slice(0, 300)}`, { status: 400 });
    if (err instanceof Anthropic.APIConnectionError) throw new LlmError("Could not reach the judge endpoint (network error).", { retryable: true });
    if (err instanceof Anthropic.APIError) throw new LlmError(`Judge model error (${err.status ?? "?"}).`, { status: err.status ?? null, retryable: (err.status ?? 0) >= 500 });
    throw err;
  }
  if (msg.stop_reason === "refusal") throw new LlmError("The judge model declined this request (refusal).");
  if (msg.stop_reason === "max_tokens") throw new LlmError("The judge output was cut off (max_tokens).", { retryable: true });
  const text = msg.content.filter(b => b.type === "text").map(b => b.text).join("");
  return { text, usage: msg.usage || null, model: msg.model || judge.model };
}

function openAiHeaders(judge) {
  const host = new URL(judge.endpoint).hostname;
  return isAzure(host) ? { "api-key": judge.apiKey } : { Authorization: `Bearer ${judge.apiKey}` };
}
async function postJson(url, headers, body) {
  let res;
  try {
    res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(15 * 60 * 1000) });
  } catch {
    throw new LlmError("Could not reach the judge endpoint (network error).", { retryable: true });
  }
  const txt = await res.text();
  if (!res.ok) {
    let detail = ""; try { detail = JSON.parse(txt)?.error?.message || ""; } catch { /* not JSON */ }
    throw new LlmError(`Judge model returned HTTP ${res.status}${detail ? ": " + String(detail).slice(0, 300) : ""}.`, { status: res.status, retryable: res.status === 429 || res.status >= 500 });
  }
  try { return JSON.parse(txt); } catch { throw new LlmError("Judge endpoint returned a response that is not JSON."); }
}
const systemText = req => req.system.map(b => b.text).join("\n\n");

async function callChat(judge, req) {
  const data = await postJson(judge.endpoint, openAiHeaders(judge), {
    model: judge.model,
    messages: [{ role: "system", content: systemText(req) }, { role: "user", content: req.user }],
    response_format: { type: "json_schema", json_schema: { name: req.schemaName, strict: true, schema: req.schema } },
    max_completion_tokens: req.maxTokens || 32000
  });
  const choice = data?.choices?.[0];
  if (choice?.finish_reason === "length") throw new LlmError("The judge output was cut off (length).", { retryable: true });
  if (choice?.message?.refusal) throw new LlmError("The judge model declined this request (refusal).");
  return { text: String(choice?.message?.content ?? ""), usage: data?.usage || null, model: data?.model || judge.model };
}

async function callResponses(judge, req) {
  const data = await postJson(judge.endpoint, openAiHeaders(judge), {
    model: judge.model,
    input: [{ role: "system", content: systemText(req) }, { role: "user", content: req.user }],
    text: { format: { type: "json_schema", name: req.schemaName, strict: true, schema: req.schema } },
    max_output_tokens: req.maxTokens || 32000
  });
  if (data?.status === "incomplete") throw new LlmError("The judge output was cut off (incomplete).", { retryable: true });
  const text = data?.output_text ?? (data?.output || []).flatMap(o => o.content || []).filter(c => c.type === "output_text").map(c => c.text).join("");
  return { text: String(text ?? ""), usage: data?.usage || null, model: data?.model || judge.model };
}
