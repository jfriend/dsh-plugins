// Spike-only probe bundle (not shipped). It checks the assumptions behind
// dsh-openrouter-cost on the pinned dsh:
//   1. a plugin's globalThis.fetch wrapper sees pi-ai's OpenRouter responses;
//   2. the SSE chunk id equals the logged replayState.response.responseId;
//   3. which request header carries the dsh session id;
//   4. whether annotating the usage chunk in the llm/stream waterfall lands
//      usage.cost in the session log.
// Observations are appended as JSON lines to $D1_SPIKE_LOG.
import { appendFileSync } from "node:fs";

export const name = "d1-spike-prototype";

const logPath = process.env.D1_SPIKE_LOG;

function log(entry) {
  if (logPath)
    appendFileSync(logPath, JSON.stringify({ t: Date.now(), ...entry }) + "\n");
}

/** response id -> { usage, sessionHeader } */
const captures = new Map();

function parseSse(text) {
  let id;
  let usage;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    let obj;
    try {
      obj = JSON.parse(data);
    } catch {
      continue;
    }
    if (!id && typeof obj.id === "string") id = obj.id;
    if (obj.usage && typeof obj.usage === "object") usage = obj.usage;
  }
  return { id, usage };
}

async function capture(response, requestHeaders) {
  try {
    const text = await response.clone().text();
    const { id, usage } = parseSse(text);
    if (id)
      captures.set(id, {
        usage,
        sessionHeader: requestHeaders["x-session-id"],
      });
    log({ ev: "capture", id, usage });
  } catch (err) {
    log({ ev: "capture-error", error: String(err) });
  }
}

function headersOf(input, init) {
  const h = new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  );
  const out = {};
  for (const [k, v] of h.entries()) {
    // Never record credentials.
    out[k] = /authorization|api-key|cookie/i.test(k) ? "<redacted>" : v;
  }
  return out;
}

export function apply(ctx) {
  log({ ev: "apply" });
  const original = globalThis.fetch;
  const wrapped = async function (input, init) {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const requestHeaders = headersOf(input, init);
    const response = await original.call(this, input, init);
    log({
      ev: "fetch",
      url,
      method: init?.method ?? (input instanceof Request ? input.method : "GET"),
      status: response.status,
      contentType: response.headers.get("content-type"),
      requestHeaders,
    });
    if (
      (response.headers.get("content-type") ?? "").includes("text/event-stream")
    )
      await capture(response, requestHeaders);
    return response;
  };
  globalThis.fetch = wrapped;

  ctx.on("llm/stream", async function* (options, next) {
    log({
      ev: "llm/stream",
      provider: options.provider,
      model: options.model,
      sessionId: options.sessionId,
    });
    let held;
    for await (const chunk of next()) {
      log({
        ev: "chunk",
        type: chunk.type,
        frozen: Object.isFrozen(chunk),
        ...(chunk.type === "usage" || chunk.type === "finish" ? { chunk } : {}),
      });
      if (chunk.type === "usage") {
        held = chunk;
        continue;
      }
      if (chunk.type === "finish" && held) {
        const responseId = chunk.replayState?.response?.responseId;
        const cap = responseId ? captures.get(responseId) : undefined;
        log({ ev: "match", responseId, found: Boolean(cap), capture: cap });
        const cost = cap?.usage?.cost;
        if (typeof cost === "number" && cap.usage.is_byok !== true) {
          held = { ...held, usage: { ...held.usage, cost } };
          log({ ev: "annotated", responseId, cost });
        }
        yield held;
        held = undefined;
      }
      yield chunk;
    }
    if (held) yield held;
  });

  ctx.effect?.(() => () => {
    if (globalThis.fetch === wrapped) globalThis.fetch = original;
  });
}
