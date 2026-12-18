import type { CaptureStore } from "./store.js";

/** Options dsh passes to the `llm/stream` waterfall. Only the session id is read. */
export interface LlmStreamOptions {
  sessionId?: string;
  provider?: string;
  model?: string;
}

/**
 * A chunk from the `llm/stream` waterfall.
 * `usage` is held until `finish`, whose `replayState.response.responseId`
 * is the provider generation id.
 */
export interface LlmChunk {
  type?: string;
  usage?: Record<string, unknown>;
  replayState?: {
    response?: {
      responseId?: unknown;
    };
  };
  [key: string]: unknown;
}

export interface AnnotateOptions {
  store: CaptureStore;
  timeoutMs: number;
}

/**
 * Hold each `usage` chunk until the following `finish` chunk, then attach
 * `usage.cost` when the cost rule produced a number.
 *
 * Tokens before `usage` are forwarded immediately. The wait is bounded by
 * `timeoutMs` and happens only when `finish` (or the end of the attempt)
 * needs a capture that is still being parsed.
 */
export async function* annotateUsageCost(
  options: LlmStreamOptions,
  next: () => AsyncIterable<LlmChunk>,
  deps: AnnotateOptions,
): AsyncGenerator<LlmChunk> {
  const sessionId =
    typeof options?.sessionId === "string" ? options.sessionId : undefined;
  const held: LlmChunk[] = [];
  let resolved: { matched: boolean; cost?: number } | undefined;

  const resolve = async (
    responseId: string | undefined,
    fallbackOnly: boolean,
  ) => {
    if (resolved) return;
    try {
      resolved = await deps.store.lookup({
        responseId,
        sessionId,
        timeoutMs: deps.timeoutMs,
        fallbackOnly,
      });
    } catch {
      resolved = { matched: false };
    }
  };

  try {
    for await (const chunk of next()) {
      if (chunk?.type === "usage") {
        if (resolved) yield withCost(chunk, resolved);
        else held.push(chunk);
        continue;
      }
      if (chunk?.type === "finish") {
        const responseId = readResponseId(chunk);
        await resolve(responseId, !responseId);
        yield* flushHeld(held, resolved);
        yield chunk;
        continue;
      }
      yield chunk;
    }
    if (held.length > 0) {
      await resolve(undefined, true);
      yield* flushHeld(held, resolved);
    }
  } catch (err) {
    if (held.length > 0) {
      await resolve(undefined, true);
      yield* flushHeld(held, resolved);
    }
    throw err;
  }
}

function* flushHeld(
  held: LlmChunk[],
  resolved: { matched: boolean; cost?: number } | undefined,
): Generator<LlmChunk> {
  for (const chunk of held) yield withCost(chunk, resolved);
  held.length = 0;
}

function withCost(
  chunk: LlmChunk,
  resolved: { matched: boolean; cost?: number } | undefined,
): LlmChunk {
  if (!resolved?.matched || resolved.cost === undefined) return chunk;
  const usage = chunk.usage;
  if (!usage || typeof usage !== "object") return chunk;
  return { ...chunk, usage: { ...usage, cost: resolved.cost } };
}

function readResponseId(chunk: LlmChunk): string | undefined {
  const id = chunk.replayState?.response?.responseId;
  return typeof id === "string" && id ? id : undefined;
}
