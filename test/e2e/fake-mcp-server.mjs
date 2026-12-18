// Zero-network fake MCP server over streamable HTTP, for the dsh ACP e2e harness.
// Exposes one tool, `ask_operator`, which answers after a configurable delay.
import http from "node:http";

export const ASK_OPERATOR_TOOL = {
  name: "ask_operator",
  description: "Ask the operator a question and wait for the answer.",
  inputSchema: {
    type: "object",
    properties: {
      question: { type: "string", minLength: 1 },
      choices: { type: "array", items: { type: "string" } },
      context: { type: "string" },
    },
    required: ["question"],
    additionalProperties: false,
  },
};

/**
 * Start the fake server on 127.0.0.1 with a random port.
 * @param {{ delayMs?: number, answer?: string }} [options]
 */
export async function startFakeMcpServer(options = {}) {
  const delayMs = options.delayMs ?? 0;
  const answer = options.answer ?? "yes";
  /** @type {Array<Record<string, unknown>>} */
  const events = [];
  const record = (event) => events.push({ at: Date.now(), ...event });

  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.method !== "POST") {
      // The optional server-initiated GET stream is not needed by this harness.
      res.writeHead(405).end();
      return;
    }
    const msg = JSON.parse(body || "{}");
    record({ kind: "request", method: msg.method, params: msg.params });
    const reply = (result) => {
      const payload = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result });
      const headers = { "mcp-session-id": "fake-session" };
      if ((req.headers.accept ?? "").includes("text/event-stream")) {
        res.writeHead(200, { ...headers, "content-type": "text/event-stream" });
        res.end(`event: message\ndata: ${payload}\n\n`);
      } else {
        res.writeHead(200, { ...headers, "content-type": "application/json" });
        res.end(payload);
      }
    };
    if (msg.method === "initialize") {
      reply({
        protocolVersion: msg.params?.protocolVersion ?? "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "sortie-tools", version: "0.0.1" },
      });
      return;
    }
    if (msg.id === undefined) {
      if (msg.method === "notifications/cancelled") {
        record({
          kind: "cancelled",
          requestId: msg.params?.requestId,
          reason: msg.params?.reason,
        });
      }
      res.writeHead(202).end();
      return;
    }
    if (msg.method === "tools/list") {
      reply({ tools: [ASK_OPERATOR_TOOL] });
      return;
    }
    if (msg.method === "tools/call") {
      const startedAt = Date.now();
      record({
        kind: "call-start",
        name: msg.params?.name,
        arguments: msg.params?.arguments,
      });
      let answered = false;
      res.on("close", () => {
        if (!answered)
          record({ kind: "call-abandoned", elapsedMs: Date.now() - startedAt });
      });
      const timer = setTimeout(() => {
        answered = true;
        record({ kind: "call-answered", elapsedMs: Date.now() - startedAt });
        reply({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                success: true,
                data: { answer, answered_by: "fake-operator" },
              }),
            },
          ],
          isError: false,
        });
      }, delayMs);
      timer.unref?.();
      return;
    }
    reply({});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    events,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
