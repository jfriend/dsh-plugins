import { capturableUrl } from "./hosts.js";
import { parseCompletionJson, SseAccumulator } from "./sse.js";
import type { CaptureStore } from "./store.js";

export interface FetchCaptureOptions {
  store: CaptureStore;
  /** Extra hosts, read on each request so env and config stay current. */
  extraHosts: () => readonly string[];
  /** Called at most once per installed slot. Must not throw. */
  onError: (message: string) => void;
}

interface Slot extends FetchCaptureOptions {
  logged: boolean;
}

const slots = new Set<Slot>();
let originalFetch: typeof fetch | undefined;
let wrapper: typeof fetch | undefined;

/**
 * Wrap `globalThis.fetch` so allowed completion responses are parsed from
 * `response.clone()` in the background. The original response is returned
 * as soon as headers are available.
 *
 * Wrappers are reference counted: a second `apply` shares the wrapper, and
 * the original `fetch` is restored only when the last slot is released and
 * nobody else has replaced `fetch`.
 */
export function installFetchCapture(options: FetchCaptureOptions): () => void {
  const slot: Slot = { ...options, logged: false };
  slots.add(slot);
  ensureWrapper();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    slots.delete(slot);
    if (slots.size === 0) restoreFetch();
  };
}

/** Test helper: drop every slot and restore `fetch` if this module still owns it. */
export function restoreFetchCapture(): void {
  slots.clear();
  restoreFetch();
}

function ensureWrapper(): void {
  if (wrapper && globalThis.fetch === wrapper) return;
  const previous = globalThis.fetch;
  originalFetch = previous;
  const wrapped = (async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const response = await previous.call(globalThis, input, init);
    if (response) {
      for (const slot of [...slots]) {
        try {
          observe(slot, input, init, response);
        } catch (err) {
          report(slot, err);
        }
      }
    }
    return response;
  }) as typeof fetch;
  wrapper = wrapped;
  globalThis.fetch = wrapped;
}

function restoreFetch(): void {
  if (wrapper && globalThis.fetch === wrapper && originalFetch)
    globalThis.fetch = originalFetch;
  wrapper = undefined;
  originalFetch = undefined;
}

function observe(
  slot: Slot,
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  response: Response,
): void {
  if (!response.ok) return;
  if (requestMethod(input, init) !== "POST") return;
  const url = requestUrl(input);
  if (!url || !capturableUrl(url, slot.extraHosts())) return;
  const contentType = response.headers.get("content-type") ?? "";
  const streaming = contentType.includes("text/event-stream");
  const json =
    contentType.includes("application/json") || contentType.includes("+json");
  if (!streaming && !json) return;

  const sessionId = sessionHeader(input, init);
  const writer = slot.store.open(sessionId);
  // The async function runs until its first await, which is the body read.
  // clone() therefore happens before this function returns the response.
  void readCaptured(slot, response, streaming, writer);
}

async function readCaptured(
  slot: Slot,
  response: Response,
  streaming: boolean,
  writer: ReturnType<CaptureStore["open"]>,
): Promise<void> {
  try {
    if (streaming) await readSse(response, writer);
    else await readJson(response, writer);
  } catch (err) {
    report(slot, err);
  } finally {
    writer.finish();
  }
}

async function readSse(
  response: Response,
  writer: ReturnType<CaptureStore["open"]>,
): Promise<void> {
  const clone = response.clone();
  const reader = clone.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  const accumulator = new SseAccumulator();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) accumulator.push(decoder.decode(value, { stream: true }));
    publish(accumulator, writer);
  }
  accumulator.push(decoder.decode());
  accumulator.end();
  publish(accumulator, writer);
}

async function readJson(
  response: Response,
  writer: ReturnType<CaptureStore["open"]>,
): Promise<void> {
  const text = await response.clone().text();
  const payload = parseCompletionJson(text);
  if (payload.id) writer.noteId(payload.id);
  if (payload.usage !== undefined) writer.noteUsage(payload.usage);
}

function publish(
  accumulator: SseAccumulator,
  writer: ReturnType<CaptureStore["open"]>,
): void {
  if (accumulator.id) writer.noteId(accumulator.id);
  if (accumulator.usage !== undefined) writer.noteUsage(accumulator.usage);
}

function report(slot: Slot, err: unknown): void {
  if (slot.logged) return;
  slot.logged = true;
  const name = err instanceof Error ? err.name : "Error";
  try {
    slot.onError(`failed to capture OpenRouter usage (${name})`);
  } catch {
    // Logging must not affect the request.
  }
}

function requestUrl(input: RequestInfo | URL): string | undefined {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  if (typeof input === "object" && input && "url" in input)
    return String(input.url);
  return undefined;
}

function requestMethod(input: RequestInfo | URL, init?: RequestInit): string {
  if (init?.method) return init.method.toUpperCase();
  if (typeof input === "object" && input && "method" in input)
    return String(input.method).toUpperCase();
  return "GET";
}

/** Read `x-session-id` only. No other header is retained. */
function sessionHeader(
  input: RequestInfo | URL,
  init?: RequestInit,
): string | undefined {
  try {
    const headers = new Headers(
      init?.headers ??
        (typeof Request !== "undefined" && input instanceof Request
          ? input.headers
          : undefined),
    );
    const value = headers.get("x-session-id");
    return value || undefined;
  } catch {
    return undefined;
  }
}
