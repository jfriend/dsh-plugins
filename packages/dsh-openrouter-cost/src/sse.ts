/** Fields read from an OpenAI-compatible completion payload. */
export interface CompletionPayload {
  id?: string;
  usage?: unknown;
}

/**
 * Incremental SSE parser. `push` accepts arbitrary byte-boundary slices;
 * events are consumed only on newline, and a trailing partial line is kept
 * until `end`.
 */
export class SseAccumulator {
  private buffer = "";
  id?: string;
  usage?: unknown;

  push(text: string): void {
    this.buffer += text;
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      let line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      this.consumeLine(line);
      newline = this.buffer.indexOf("\n");
    }
  }

  /** Flush a final line that was not terminated. */
  end(): void {
    if (this.buffer.length > 0) {
      const line = this.buffer.endsWith("\r")
        ? this.buffer.slice(0, -1)
        : this.buffer;
      this.buffer = "";
      this.consumeLine(line);
    }
  }

  private consumeLine(line: string): void {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") return;
    let payload: unknown;
    try {
      payload = JSON.parse(data);
    } catch {
      return;
    }
    this.apply(payload);
  }

  private apply(payload: unknown): void {
    if (!payload || typeof payload !== "object") return;
    const record = payload as { id?: unknown; usage?: unknown };
    if (!this.id && typeof record.id === "string" && record.id)
      this.id = record.id;
    if (
      record.usage &&
      typeof record.usage === "object" &&
      !Array.isArray(record.usage)
    )
      this.usage = record.usage;
  }
}

/** Parse a non-streaming JSON completion body. Malformed JSON yields nothing. */
export function parseCompletionJson(text: string): CompletionPayload {
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return {};
  }
  if (!payload || typeof payload !== "object") return {};
  const record = payload as { id?: unknown; usage?: unknown };
  return {
    id: typeof record.id === "string" && record.id ? record.id : undefined,
    usage:
      record.usage &&
      typeof record.usage === "object" &&
      !Array.isArray(record.usage)
        ? record.usage
        : undefined,
  };
}
