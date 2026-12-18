/**
 * Zero-network fake OpenRouter server for end-to-end tests.
 *
 * It speaks just enough of the OpenAI-compatible Chat Completions API that
 * pi-ai (used by dsh) accepts: `POST .../chat/completions` answered with a
 * Server-Sent Events stream whose chunks carry an OpenRouter-style `id`
 * (`gen-...`) and whose final chunk carries `usage` including `cost`.
 * It binds to 127.0.0.1 on an ephemeral port and never contacts the network.
 */
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";

/** OpenRouter usage object as it appears in the final stream chunk. */
export interface FakeUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cost?: number;
  is_byok?: boolean;
  cost_details?: Record<string, number | null>;
  [key: string]: unknown;
}

/** One scripted model response. */
export interface FakeCompletion {
  /** Generation id echoed as `id` on every SSE chunk. Defaults to a synthetic `gen-...`. */
  id?: string;
  /** Assistant text to stream. */
  text?: string;
  /** Tool calls to stream instead of (or after) text. */
  toolCalls?: { id: string; name: string; arguments: string }[];
  /** Usage reported in the final chunk. `null` omits usage entirely. */
  usage?: FakeUsage | null;
  /** Model name echoed in chunks. */
  model?: string;
  /** Delay in ms between SSE writes, to exercise chunk boundaries. */
  chunkDelayMs?: number;
  /** Split SSE writes at arbitrary byte offsets (exercises partial reads). */
  splitBytes?: number;
}

/** A request observed by the fake server. Headers never include credentials. */
export interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  /** Generation id the server answered with, when it streamed a completion. */
  responseId?: string;
  at: number;
}

export interface FakeOpenRouter {
  /** Base URL to configure as the provider `baseURL` (includes `/api/v1`). */
  baseURL: string;
  port: number;
  requests: RecordedRequest[];
  /** Queue scripted completions; when the queue is empty `defaultCompletion` is used. */
  enqueue(...completions: FakeCompletion[]): void;
  defaultCompletion: FakeCompletion;
  close(): Promise<void>;
}

export const DEFAULT_USAGE: FakeUsage = {
  prompt_tokens: 11,
  completion_tokens: 5,
  total_tokens: 16,
  cost: 0.012345,
  is_byok: false,
};

const REDACTED_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "cookie",
  "proxy-authorization",
]);

let counter = 0;
function syntheticId(): string {
  counter += 1;
  return `gen-fake-${Date.now().toString(36)}-${counter.toString(36)}`;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    req.on("data", (c: Buffer) => parts.push(c));
    req.on("end", () => resolve(Buffer.concat(parts).toString("utf8")));
    req.on("error", reject);
  });
}

function sseFrames(c: FakeCompletion, id: string): string[] {
  const model = c.model ?? "deepseek/deepseek-v4-flash";
  const base = {
    id,
    object: "chat.completion.chunk",
    created: 1,
    model,
    provider: "FakeProvider",
  };
  const frames: string[] = [];
  const frame = (o: unknown) => frames.push(`data: ${JSON.stringify(o)}\n\n`);
  frame({
    ...base,
    choices: [
      {
        index: 0,
        delta: { role: "assistant", content: "" },
        finish_reason: null,
      },
    ],
  });
  const text = c.text ?? (c.toolCalls?.length ? undefined : "Hello from fake.");
  if (text !== undefined) {
    const mid = Math.ceil(text.length / 2);
    for (const part of [text.slice(0, mid), text.slice(mid)]) {
      if (part)
        frame({
          ...base,
          choices: [
            { index: 0, delta: { content: part }, finish_reason: null },
          ],
        });
    }
  }
  for (const [i, tc] of (c.toolCalls ?? []).entries()) {
    frame({
      ...base,
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: i,
                id: tc.id,
                type: "function",
                function: { name: tc.name, arguments: tc.arguments },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    });
  }
  const finish = c.toolCalls?.length ? "tool_calls" : "stop";
  frame({
    ...base,
    choices: [{ index: 0, delta: {}, finish_reason: finish }],
  });
  const usage = c.usage === undefined ? DEFAULT_USAGE : c.usage;
  if (usage !== null) frame({ ...base, choices: [], usage });
  frames.push("data: [DONE]\n\n");
  return frames;
}

async function writeFrames(
  res: ServerResponse,
  frames: string[],
  c: FakeCompletion,
): Promise<void> {
  const payload = Buffer.from(frames.join(""), "utf8");
  const step = c.splitBytes && c.splitBytes > 0 ? c.splitBytes : payload.length;
  for (let off = 0; off < payload.length; off += step) {
    res.write(payload.subarray(off, Math.min(off + step, payload.length)));
    if (c.chunkDelayMs) await new Promise((r) => setTimeout(r, c.chunkDelayMs));
  }
  res.end();
}

/** Start a fake OpenRouter on 127.0.0.1 with an ephemeral port. */
export async function startFakeOpenRouter(
  defaultCompletion: FakeCompletion = {},
): Promise<FakeOpenRouter> {
  const requests: RecordedRequest[] = [];
  const queue: FakeCompletion[] = [];
  const state = { defaultCompletion };

  const server = createServer((req, res) => {
    void (async () => {
      const raw = await readBody(req);
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        headers[k] = REDACTED_HEADERS.has(k)
          ? "<redacted>"
          : Array.isArray(v)
            ? v.join(",")
            : v;
      }
      let body: unknown = raw;
      try {
        body = raw ? JSON.parse(raw) : undefined;
      } catch {
        /* keep raw */
      }
      const record: RecordedRequest = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers,
        body,
        at: Date.now(),
      };
      requests.push(record);

      if (req.method === "GET" && /\/models(\?|$)/.test(req.url ?? "")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ data: [{ id: "deepseek/deepseek-v4-flash" }] }),
        );
        return;
      }
      if (
        req.method !== "POST" ||
        !/\/chat\/completions(\?|$)/.test(req.url ?? "")
      ) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ error: { message: "fake openrouter: not found" } }),
        );
        return;
      }
      const c = queue.shift() ?? state.defaultCompletion;
      const id = c.id ?? syntheticId();
      record.responseId = id;
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      await writeFrames(res, sseFrames(c, id), c);
    })().catch((err: unknown) => {
      if (!res.headersSent)
        res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: String(err) } }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseURL: `http://127.0.0.1:${port}/api/v1`,
    port,
    requests,
    enqueue: (...cs) => queue.push(...cs),
    get defaultCompletion() {
      return state.defaultCompletion;
    },
    set defaultCompletion(c: FakeCompletion) {
      state.defaultCompletion = c;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((e) => (e ? reject(e) : resolve()));
      }),
  };
}
