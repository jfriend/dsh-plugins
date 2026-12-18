import { describe, expect, it } from "vitest";
import { parseCompletionJson, SseAccumulator } from "../src/sse.js";

function parse(chunks: string[]): SseAccumulator {
  const accumulator = new SseAccumulator();
  for (const chunk of chunks) accumulator.push(chunk);
  accumulator.end();
  return accumulator;
}

function event(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

describe("SseAccumulator", () => {
  it("parses a completion split across byte boundaries", () => {
    const text = [
      event({ id: "gen-split", choices: [{ delta: { content: "a" } }] }),
      event({
        id: "gen-split",
        usage: { cost: 0.25, is_byok: false, prompt_tokens: 3 },
      }),
      "data: [DONE]\n\n",
    ].join("");
    const chunks: string[] = [];
    for (let i = 0; i < text.length; i += 3) chunks.push(text.slice(i, i + 3));
    const parsed = parse(chunks);
    expect(parsed.id).toBe("gen-split");
    expect(parsed.usage).toMatchObject({ cost: 0.25, is_byok: false });
  });

  it("keeps a line split between the carriage return and the newline", () => {
    const parsed = parse([
      'data: {"id":"gen-crlf","usage":{"cost":1}}\r',
      "\n",
      "data: [DONE]\r\n",
    ]);
    expect(parsed.id).toBe("gen-crlf");
    expect(parsed.usage).toMatchObject({ cost: 1 });
  });

  it("ignores [DONE] and keeps the usage parsed before it", () => {
    const parsed = parse([
      event({ id: "gen-done", usage: { cost: 2 } }),
      "data: [DONE]\n\n",
    ]);
    expect(parsed.id).toBe("gen-done");
    expect(parsed.usage).toMatchObject({ cost: 2 });
  });

  it("skips malformed JSON lines and still reads a later usage chunk", () => {
    const parsed = parse([
      "data: {not-json}\n",
      "data:\n",
      event({ id: "gen-ok", choices: [] }),
      event({ id: "gen-ok", usage: { cost: 0.5, is_byok: false } }),
    ]);
    expect(parsed.id).toBe("gen-ok");
    expect(parsed.usage).toMatchObject({ cost: 0.5 });
  });

  it("keeps the last usage object when several are present", () => {
    const parsed = parse([
      event({ id: "gen-multi", usage: { cost: 0.1, is_byok: false } }),
      event({ id: "gen-multi", usage: { cost: 0.9, is_byok: true } }),
    ]);
    expect(parsed.usage).toMatchObject({ cost: 0.9, is_byok: true });
  });

  it("flushes a final unterminated data line", () => {
    const parsed = parse(['data: {"id":"gen-tail","usage":{"cost":3}}']);
    expect(parsed.id).toBe("gen-tail");
    expect(parsed.usage).toMatchObject({ cost: 3 });
  });
});

describe("parseCompletionJson", () => {
  it("reads id and usage from a JSON body", () => {
    expect(
      parseCompletionJson(
        JSON.stringify({
          id: "gen-json",
          usage: { cost: 0.4, is_byok: false },
        }),
      ),
    ).toEqual({
      id: "gen-json",
      usage: { cost: 0.4, is_byok: false },
    });
  });

  it("returns nothing for malformed JSON", () => {
    expect(parseCompletionJson("{")).toEqual({});
  });
});
