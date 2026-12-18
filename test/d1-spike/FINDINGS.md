# D1 spike findings (#3)

Target: `@deepseek-ai/dsh@0.3.0-rc.4` (pi-ai `@earendil-works/pi-ai` 1.10.0), `acp` profile, provider route `openrouter` with `baseURL` pointed at the local fake OpenRouter in `test/e2e/fake-openrouter.ts`. The probe bundle is `test/d1-spike/prototype-plugin/`, installed with `dsh plugin --profile acp add`. Run with `pnpm test` (needs `dsh` on `PATH`, or `DSH_BIN`).

## Results

1. **`globalThis.fetch` wrapper sees pi-ai's responses: yes.** The probe replaced `globalThis.fetch` in `apply()` and observed `POST <baseURL>/chat/completions` returning `200` `text/event-stream`. `globalThis.fetch` is Node's own wrapper function (not the literal native binding), and replacing it is honoured by the OpenAI SDK that pi-ai uses. The probe read `response.clone()` and parsed the SSE `id` and final `usage`.
2. **SSE chunk `id` equals the logged `responseId`: yes.** The fake server sent `id: "gen-spike-0001"` on every chunk; the session log has `data.message.source.replayState.response.responseId = "gen-spike-0001"`, and the `finish` chunk seen by the `llm/stream` listener carries the same `replayState.response.responseId`.
3. **`x-session-id`: present, equal to the dsh/ACP session id.** It was seen both by the fake server and by the fetch wrapper, and it equals `session/new`'s `sessionId`, the session log header `id`, and `options.sessionId` in the `llm/stream` listener. pi-ai only sends it when the route is detected as OpenRouter (`provider === "openrouter"` or the base URL contains `openrouter.ai`) and cache retention is not `none`, so `responseId` is the primary key and `x-session-id`/`options.sessionId` is only a fallback.
4. **`llm/stream` annotation lands `usage.cost` in the log: yes.** Holding the `usage` chunk until the `finish` chunk, looking up the capture by `replayState.response.responseId`, and yielding a copy `{ ...held, usage: { ...held.usage, cost } }` produced `data.usage.cost = 0.012345` on the `assistant/message` row and the same `cost` in the row's embedded `stream` usage chunk. Chunks reaching the listener were not frozen.

## Observed session log row (decoded `session.v4.jsonl.zstd`)

```json
{
  "type": "assistant/message",
  "seq": 13,
  "data": {
    "turn": 1,
    "step": 1,
    "message": {
      "role": "assistant",
      "content": [{ "type": "text", "text": "Hello from fake." }],
      "source": {
        "kind": "model",
        "provider": "openrouter",
        "model": "deepseek/deepseek-v4-flash",
        "replayState": {
          "response": {
            "kind": "pi-ai",
            "version": 2,
            "api": "openai-completions",
            "provider": "openrouter",
            "model": "deepseek/deepseek-v4-flash",
            "responseId": "gen-spike-0001",
            "stopReason": "stop"
          },
          "blocks": [{ "type": "text" }]
        }
      }
    },
    "usage": {
      "inputTokens": 11,
      "outputTokens": 5,
      "totalTokens": 16,
      "cost": 0.012345
    },
    "stream": [
      {
        "type": "chunk",
        "chunk": {
          "type": "usage",
          "usage": {
            "inputTokens": 11,
            "outputTokens": 5,
            "totalTokens": 16,
            "cost": 0.012345
          }
        }
      }
    ]
  }
}
```

(Trimmed: message id, timestamps and non-usage stream entries omitted.)

## Notes for #4

- The probe awaits reading the clone before returning the `Response`, so the capture is always complete before any `llm/stream` chunk arrives. That delays delivery of the response to pi-ai until the stream ends. The bundle should read the clone in the background as specified, and the `llm/stream` wrapper should tolerate a capture that is still being parsed when `finish` arrives (for example by awaiting the pending capture with a short bound).
- Capture must match on the response, not the host alone, when tests point `baseURL` at `127.0.0.1`: the host allowlist needs the configured test hosts or the route check.
- The request carried `accept: application/json` even though the response was SSE; detect streaming by the response `content-type`.
- Session logs were written as `session.v4.jsonl.zstd`. dsh appends each batch as its own zstd frame, so a decoder has to walk every frame; `zlib.zstdDecompressSync` returns only the first one (Node >= 22.15 / 23.8).
