import { afterEach, describe, expect, it } from "vitest";
import { restoreFetchCapture } from "../src/capture.js";
import { apply, type PluginContext } from "../src/index.js";
import { annotateUsageCost, type LlmChunk } from "../src/stream.js";
import { CaptureStore } from "../src/store.js";

const nativeFetch = globalThis.fetch;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function collect(source: AsyncIterable<LlmChunk>): Promise<LlmChunk[]> {
  const chunks: LlmChunk[] = [];
  for await (const chunk of source) chunks.push(chunk);
  return chunks;
}

function sse(frames: unknown[]): string {
  return (
    frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") +
    "data: [DONE]\n\n"
  );
}

function completion(id: string, usage: Record<string, unknown>): string {
  return sse([
    { id, choices: [{ delta: { content: "Hi" } }] },
    { id, usage },
  ]);
}

interface Harness {
  ctx: PluginContext & { dispose(): void };
  logs: string[];
  /** Replace the fetch implementation underneath the plugin wrapper. */
  use(impl: typeof fetch): void;
  stream(
    options: { sessionId?: string },
    chunks: LlmChunk[],
  ): Promise<LlmChunk[]>;
  /** Run the registered waterfall over a source that can throw. */
  run(
    options: { sessionId?: string },
    source: () => AsyncIterable<LlmChunk>,
  ): Promise<LlmChunk[]>;
  /** The waterfall iterable, so a test can observe chunks yielded before an error. */
  iterate(
    options: { sessionId?: string },
    source: () => AsyncIterable<LlmChunk>,
  ): AsyncIterable<LlmChunk>;
}

function harness(config?: unknown, passthrough = false): Harness {
  const logs: string[] = [];
  let impl: typeof fetch = globalThis.fetch;
  if (!passthrough) {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
      impl(input, init)) as typeof fetch;
  }
  const listeners: Array<
    (
      options: { sessionId?: string },
      next: () => AsyncIterable<LlmChunk>,
    ) => AsyncIterable<LlmChunk>
  > = [];
  const disposers: Array<() => void> = [];
  const ctx = {
    logs,
    on(event: string, listener: (typeof listeners)[number]) {
      if (event === "llm/stream") listeners.push(listener);
    },
    effect(execute: () => void | (() => void)) {
      const dispose = execute();
      if (typeof dispose === "function") disposers.push(dispose);
    },
    logger: {
      debug(message: string) {
        logs.push(message);
      },
    },
    dispose() {
      for (const dispose of disposers.splice(0)) dispose();
    },
  };
  apply(ctx, config);
  return {
    ctx,
    logs,
    use(next) {
      impl = next;
    },
    stream: (options, chunks) =>
      harnessRun(listeners, options, async function* () {
        for (const chunk of chunks) yield chunk;
      }),
    run: (options, source) => harnessRun(listeners, options, source),
    iterate(options, source) {
      const listener = listeners[0];
      if (!listener) throw new Error("llm/stream was not registered");
      return listener(options, source);
    },
  };
}

async function harnessRun(
  listeners: Array<
    (
      options: { sessionId?: string },
      next: () => AsyncIterable<LlmChunk>,
    ) => AsyncIterable<LlmChunk>
  >,
  options: { sessionId?: string },
  source: () => AsyncIterable<LlmChunk>,
): Promise<LlmChunk[]> {
  const listener = listeners[0];
  if (!listener) throw new Error("llm/stream was not registered");
  return collect(listener(options, source));
}

afterEach(() => {
  restoreFetchCapture();
  globalThis.fetch = nativeFetch;
});

describe("CaptureStore", () => {
  it("waits for the capture that matches the response id", async () => {
    const store = new CaptureStore({ ttlMs: 60_000 });
    const writer = store.open("session-a");
    writer.noteId("gen-wait");
    let settled = false;
    const pending = store
      .lookup({
        responseId: "gen-wait",
        sessionId: "session-a",
        timeoutMs: 500,
      })
      .then((result) => {
        settled = true;
        return result;
      });
    await delay(20);
    expect(settled).toBe(false);
    writer.noteUsage({ cost: 1.25, is_byok: false });
    writer.finish();
    await expect(pending).resolves.toEqual({ matched: true, cost: 1.25 });
    expect(store.size).toBe(0);
    store.dispose();
  });

  it("returns without a cost when the capture does not finish in time", async () => {
    const store = new CaptureStore({ ttlMs: 60_000 });
    const writer = store.open("session-a");
    writer.noteId("gen-stall");
    const started = Date.now();
    const result = await store.lookup({
      responseId: "gen-stall",
      sessionId: "session-a",
      timeoutMs: 40,
    });
    expect(Date.now() - started).toBeLessThan(400);
    expect(result.matched).toBe(true);
    expect(result.cost).toBeUndefined();
    writer.finish();
    store.dispose();
  });

  it("keeps retries distinct and falls back to the newest capture for the session", async () => {
    const store = new CaptureStore({ ttlMs: 60_000 });
    const first = store.open("session-a");
    first.noteId("gen-1");
    first.noteUsage({ cost: 0.1, is_byok: false });
    first.finish();
    const second = store.open("session-a");
    second.noteId("gen-2");
    second.noteUsage({ cost: 0.2, is_byok: false });
    second.finish();

    await expect(
      store.lookup({
        responseId: "gen-1",
        sessionId: "session-a",
        timeoutMs: 20,
      }),
    ).resolves.toEqual({ matched: true, cost: 0.1 });
    await expect(
      store.lookup({
        sessionId: "session-a",
        timeoutMs: 20,
        fallbackOnly: true,
      }),
    ).resolves.toEqual({ matched: true, cost: 0.2 });
    store.dispose();
  });

  it("does not borrow another session's capture", async () => {
    const store = new CaptureStore({ ttlMs: 60_000 });
    const other = store.open("session-b");
    other.noteId("gen-b");
    other.noteUsage({ cost: 9, is_byok: false });
    other.finish();
    await expect(
      store.lookup({
        responseId: "gen-missing",
        sessionId: "session-a",
        timeoutMs: 10,
      }),
    ).resolves.toEqual({ matched: false });
    await expect(
      store.lookup({
        responseId: "gen-b",
        sessionId: "session-b",
        timeoutMs: 10,
      }),
    ).resolves.toEqual({ matched: true, cost: 9 });
    store.dispose();
  });

  it("drops captures when they expire or the map is over capacity", () => {
    let now = 1_000;
    const store = new CaptureStore({
      ttlMs: 500,
      maxEntries: 2,
      now: () => now,
    });
    for (const [id, at] of [
      ["gen-old", 1_000],
      ["gen-mid", 1_100],
      ["gen-new", 1_200],
    ] as const) {
      now = at;
      const writer = store.open("session-a");
      writer.noteId(id);
      writer.noteUsage({ cost: 1, is_byok: false });
      writer.finish();
    }
    expect(store.size).toBeLessThanOrEqual(2);
    now = 2_000;
    store.evict();
    expect(store.size).toBe(0);
    store.dispose();
  });
});

describe("fetch capture and llm/stream", () => {
  it("parses a background clone without waiting for the body to finish", async () => {
    const plugin = harness({
      awaitTimeoutMs: 500,
      allowedHosts: ["127.0.0.1"],
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const encoder = new TextEncoder();
    const prefix = `data: ${JSON.stringify({ id: "gen-bg", choices: [] })}\n\n`;
    const rest = `data: ${JSON.stringify({
      id: "gen-bg",
      usage: { cost: 0.25, is_byok: false },
    })}\n\ndata: [DONE]\n\n`;
    plugin.use(
      async () =>
        new Response(
          new ReadableStream({
            async start(controller) {
              controller.enqueue(encoder.encode(prefix));
              await gate;
              controller.enqueue(encoder.encode(rest));
              controller.close();
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
    );

    const started = Date.now();
    const response = await globalThis.fetch(
      "https://api.openrouter.ai/api/v1/chat/completions",
      {
        method: "POST",
        headers: {
          accept: "application/json",
          "x-session-id": "session-a",
          authorization: "Bearer secret-token",
        },
      },
    );
    expect(Date.now() - started).toBeLessThan(200);

    let finished = false;
    const pending = plugin
      .stream({ sessionId: "session-a" }, [
        { type: "text", text: "Hi" },
        {
          type: "usage",
          usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
        },
        {
          type: "finish",
          replayState: { response: { responseId: "gen-bg" } },
        },
      ])
      .then((chunks) => {
        finished = true;
        return chunks;
      });
    await delay(30);
    expect(finished).toBe(false);
    release();
    const chunks = await pending;
    expect(chunks.map((chunk) => chunk.type)).toEqual([
      "text",
      "usage",
      "finish",
    ]);
    expect(chunks[1]?.usage).toMatchObject({
      inputTokens: 2,
      outputTokens: 1,
      totalTokens: 3,
      cost: 0.25,
    });
    expect(await response.text()).toContain("gen-bg");
    plugin.ctx.dispose();
  });

  it("records cost for is_byok false, omitted, and zero, and omits it when is_byok is true", async () => {
    const plugin = harness({ awaitTimeoutMs: 500 });
    const cases = [
      {
        id: "gen-false",
        usage: { cost: 0.012345, is_byok: false },
        cost: 0.012345,
      },
      { id: "gen-omitted", usage: { cost: 0.2 }, cost: 0.2 },
      { id: "gen-zero", usage: { cost: 0, is_byok: false }, cost: 0 },
      { id: "gen-byok", usage: { cost: 4, is_byok: true }, cost: undefined },
    ];
    plugin.use(async (input) => {
      const id = new URL(String(input)).searchParams.get("id") ?? "gen-false";
      const selected = cases.find((item) => item.id === id) ?? cases[0]!;
      return new Response(completion(selected.id, selected.usage), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });
    for (const item of cases) {
      const response = await globalThis.fetch(
        `https://openrouter.ai/api/v1/chat/completions?id=${item.id}`,
        { method: "POST", headers: { "x-session-id": "session-a" } },
      );
      await Promise.all([response.text(), delay(0)]);
      const chunks = await plugin.stream({ sessionId: "session-a" }, [
        {
          type: "usage",
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        },
        { type: "finish", replayState: { response: { responseId: item.id } } },
      ]);
      const usage = chunks.find((chunk) => chunk.type === "usage")?.usage;
      if (item.cost === undefined) expect(usage).not.toHaveProperty("cost");
      else expect(usage?.cost).toBe(item.cost);
    }
    plugin.ctx.dispose();
  });

  it("reassembles SSE frames split one byte at a time and reads JSON bodies", async () => {
    const plugin = harness({ awaitTimeoutMs: 500 });
    const text = completion("gen-bytes", { cost: 0.75, is_byok: false });
    const bytes = new TextEncoder().encode(text);
    plugin.use(async (input) => {
      const url = String(input);
      if (url.includes("/json")) {
        return new Response(
          JSON.stringify({ id: "gen-json", usage: { cost: 0.33 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      let offset = 0;
      return new Response(
        new ReadableStream({
          pull(controller) {
            if (offset >= bytes.length) {
              controller.close();
              return;
            }
            controller.enqueue(bytes.slice(offset, offset + 1));
            offset += 1;
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    });
    const streamed = await globalThis.fetch(
      "https://api.openrouter.ai/api/v1/chat/completions",
      { method: "POST", headers: { "x-session-id": "s" } },
    );
    await Promise.all([streamed.arrayBuffer(), delay(0)]);
    const streamChunks = await plugin.stream({ sessionId: "s" }, [
      { type: "usage", usage: { inputTokens: 1 } },
      {
        type: "finish",
        replayState: { response: { responseId: "gen-bytes" } },
      },
    ]);
    expect(streamChunks[0]?.usage?.cost).toBe(0.75);

    const json = await globalThis.fetch(
      "https://api.openrouter.ai/api/v1/chat/completions/json",
      { method: "POST", headers: { "x-session-id": "s" } },
    );
    await Promise.all([json.text(), delay(0)]);
    const jsonChunks = await plugin.stream({ sessionId: "s" }, [
      { type: "usage", usage: { inputTokens: 1 } },
      { type: "finish", replayState: { response: { responseId: "gen-json" } } },
    ]);
    expect(jsonChunks[0]?.usage?.cost).toBe(0.33);
    plugin.ctx.dispose();
  });

  it("correlates retries, concurrent sessions, and sub-agents by response id", async () => {
    const plugin = harness({ awaitTimeoutMs: 500 });
    plugin.use(async (input) => {
      const url = new URL(String(input));
      const id = url.searchParams.get("id") ?? "gen-x";
      const cost = Number(url.searchParams.get("cost"));
      return new Response(completion(id, { cost, is_byok: false }), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });

    const turn = async (sessionId: string, id: string, cost: number) => {
      const response = await globalThis.fetch(
        `https://api.openrouter.ai/api/v1/chat/completions?id=${id}&cost=${cost}`,
        { method: "POST", headers: { "x-session-id": sessionId } },
      );
      await response.text();
      const chunks = await plugin.stream({ sessionId }, [
        {
          type: "usage",
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        },
        { type: "finish", replayState: { response: { responseId: id } } },
      ]);
      return chunks.find((chunk) => chunk.type === "usage")?.usage?.cost;
    };

    expect(await turn("session-a", "gen-retry-1", 0.1)).toBe(0.1);
    expect(await turn("session-a", "gen-retry-2", 0.2)).toBe(0.2);

    const [parent, child, other] = await Promise.all([
      turn("parent-session", "gen-parent", 0.3),
      turn("subagent-session", "gen-child", 0.4),
      turn("other-session", "gen-other", 0.5),
    ]);
    expect(parent).toBe(0.3);
    expect(child).toBe(0.4);
    expect(other).toBe(0.5);
    plugin.ctx.dispose();
  });

  it("falls back to the newest capture for the session when the attempt has no finish chunk", async () => {
    const plugin = harness({ awaitTimeoutMs: 500 });
    plugin.use(
      async () =>
        new Response(
          completion("gen-fallback", { cost: 0.42, is_byok: false }),
          {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          },
        ),
    );
    const response = await globalThis.fetch(
      "https://openrouter.ai/api/v1/chat/completions",
      { method: "POST", headers: { "x-session-id": "session-a" } },
    );
    await response.text();
    const chunks = await plugin.stream({ sessionId: "session-a" }, [
      { type: "text", text: "partial" },
      { type: "usage", usage: { inputTokens: 4 } },
    ]);
    expect(chunks.find((chunk) => chunk.type === "usage")?.usage?.cost).toBe(
      0.42,
    );
    plugin.ctx.dispose();
  });

  it("yields the held usage chunk and rethrows when the attempt errors", async () => {
    const plugin = harness({ awaitTimeoutMs: 500 });
    plugin.use(
      async () =>
        new Response(completion("gen-err", { cost: 0.07, is_byok: false }), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    );
    const response = await globalThis.fetch(
      "https://openrouter.ai/api/v1/chat/completions",
      { method: "POST", headers: { "x-session-id": "session-a" } },
    );
    await response.text();
    const yielded: LlmChunk[] = [];
    let thrown: unknown;
    try {
      for await (const chunk of plugin.iterate(
        { sessionId: "session-a" },
        async function* () {
          yield { type: "usage", usage: { inputTokens: 1 } };
          throw new Error("attempt failed");
        },
      ))
        yielded.push(chunk);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe("attempt failed");
    expect(yielded[0]?.usage?.cost).toBe(0.07);
    plugin.ctx.dispose();
  });

  it("leaves non-OpenRouter hosts untouched and logs a capture failure once", async () => {
    const plugin = harness();
    let pulls = 0;
    plugin.use(async (input) => {
      const url = String(input);
      if (url.includes("example.com")) {
        return new Response(
          completion("gen-other", { cost: 8, is_byok: false }),
          {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          },
        );
      }
      pulls += 1;
      return new Response(
        new ReadableStream({
          pull() {
            throw new Error("socket closed");
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    });

    const other = await globalThis.fetch(
      "https://example.com/api/v1/chat/completions",
      { method: "POST" },
    );
    await other.text();
    const untouched = await plugin.stream({ sessionId: "session-a" }, [
      { type: "usage", usage: { inputTokens: 1 } },
      {
        type: "finish",
        replayState: { response: { responseId: "gen-other" } },
      },
    ]);
    expect(untouched[0]?.usage).not.toHaveProperty("cost");

    const failed = await globalThis.fetch(
      "https://api.openrouter.ai/api/v1/chat/completions",
      { method: "POST" },
    );
    await failed.text().catch(() => undefined);
    await globalThis.fetch(
      "https://api.openrouter.ai/api/v1/chat/completions",
      {
        method: "POST",
      },
    );
    await delay(20);
    expect(pulls).toBe(2);
    expect(
      plugin.logs.filter((line) => line.includes("failed to capture")),
    ).toHaveLength(1);
    plugin.ctx.dispose();
  });

  it("restores fetch when the last plugin instance is disposed", async () => {
    const original = async () => new Response("original", { status: 200 });
    globalThis.fetch = original as typeof fetch;
    const first = harness(undefined, true);
    const second = harness(undefined, true);
    expect(globalThis.fetch).not.toBe(original);
    first.ctx.dispose();
    expect(globalThis.fetch).not.toBe(original);
    const response = await globalThis.fetch(
      "https://example.com/api/v1/chat/completions",
    );
    expect(response.status).toBe(200);
    second.ctx.dispose();
    expect(globalThis.fetch).toBe(original);

    const replaced = async () => new Response("replaced", { status: 204 });
    const third = harness(undefined, true);
    globalThis.fetch = replaced as typeof fetch;
    third.ctx.dispose();
    expect(globalThis.fetch).toBe(replaced);
  });

  it("reads extra hosts from config and the environment", async () => {
    const previous = process.env.DSH_OPENROUTER_COST_ALLOWED_HOSTS;
    process.env.DSH_OPENROUTER_COST_ALLOWED_HOSTS = "localhost";
    const plugin = harness({ extraHosts: ["127.0.0.1"] });
    plugin.use(
      async () =>
        new Response(completion("gen-local", { cost: 0.05, is_byok: false }), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    );
    try {
      for (const base of ["http://127.0.0.1:9", "http://localhost:9"]) {
        const response = await globalThis.fetch(
          `${base}/api/v1/chat/completions`,
          {
            method: "POST",
            headers: { "x-session-id": "local" },
          },
        );
        await response.text();
      }
      const chunks = await plugin.stream({ sessionId: "local" }, [
        { type: "usage", usage: { inputTokens: 1 } },
        {
          type: "finish",
          replayState: { response: { responseId: "gen-local" } },
        },
      ]);
      expect(chunks[0]?.usage?.cost).toBe(0.05);
    } finally {
      if (previous === undefined)
        delete process.env.DSH_OPENROUTER_COST_ALLOWED_HOSTS;
      else process.env.DSH_OPENROUTER_COST_ALLOWED_HOSTS = previous;
      plugin.ctx.dispose();
    }
  });
});

describe("annotateUsageCost", () => {
  it("forwards tokens before it waits on finish", async () => {
    const store = new CaptureStore({ ttlMs: 60_000 });
    const writer = store.open("session-a");
    writer.noteId("gen-order");
    const iterator = annotateUsageCost(
      { sessionId: "session-a" },
      async function* () {
        yield { type: "text", text: "token" };
        yield { type: "usage", usage: { inputTokens: 1 } };
        yield {
          type: "finish",
          replayState: { response: { responseId: "gen-order" } },
        };
      },
      { store, timeoutMs: 500 },
    )[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toMatchObject({
      value: { type: "text", text: "token" },
    });
    const rest = iterator.next();
    await delay(15);
    writer.noteUsage({ cost: 0.8, is_byok: false });
    writer.finish();
    await expect(rest).resolves.toMatchObject({
      value: { type: "usage", usage: { cost: 0.8 } },
    });
    await expect(iterator.next()).resolves.toMatchObject({
      value: { type: "finish" },
    });
    store.dispose();
  });
});
