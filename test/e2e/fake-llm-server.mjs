// Zero-network fake OpenRouter-compatible chat completions server (SSE).
// The first request of a turn gets a tool call to the exposed ask_operator tool;
// the follow-up request (after the tool result) gets a final text answer.
// Every request's tool list is recorded so tests can assert the exact tool names.
import http from "node:http";

export async function startFakeLlmServer() {
  /** @type {Array<{ tools: string[], toolResults: unknown[], model?: string, systemText: string }>} */
  const requests = [];

  function textOf(content) {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .map((part) => (typeof part?.text === "string" ? part.text : ""))
        .join("\n");
    }
    return "";
  }

  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.method !== "POST" || !req.url?.includes("/chat/completions")) {
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ data: [] }));
      return;
    }
    const j = JSON.parse(body || "{}");
    const tools = (j.tools ?? []).map((t) => t.function?.name ?? t.name);
    const messages = j.messages ?? [];
    const toolResults = messages
      .filter((m) => m.role === "tool")
      .map((m) => m.content);
    const systemText = messages
      .filter((m) => m.role === "system" || m.role === "developer")
      .map((m) => textOf(m.content))
      .join("\n");
    requests.push({ tools, toolResults, model: j.model, systemText });

    const askTool = tools.find(
      (n) => typeof n === "string" && n.endsWith("ask_operator"),
    );
    const chunk = (delta, finish) =>
      "data: " +
      JSON.stringify({
        id: "gen-fake-1",
        object: "chat.completion.chunk",
        created: 1,
        model: j.model,
        choices: [{ index: 0, delta, finish_reason: finish ?? null }],
      }) +
      "\n\n";
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (toolResults.length === 0 && askTool) {
      res.write(
        chunk({
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: "call_1",
              type: "function",
              function: {
                name: askTool,
                arguments: JSON.stringify({ question: "Proceed?" }),
              },
            },
          ],
        }),
      );
      res.write(chunk({}, "tool_calls"));
    } else {
      res.write(
        chunk({
          role: "assistant",
          content: "done: " + JSON.stringify(toolResults),
        }),
      );
      res.write(chunk({}, "stop"));
    }
    res.write(
      "data: " +
        JSON.stringify({
          id: "gen-fake-1",
          object: "chat.completion.chunk",
          created: 1,
          model: j.model,
          choices: [],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }) +
        "\n\n",
    );
    res.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseURL: `http://127.0.0.1:${port}/api/v1`,
    requests,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
