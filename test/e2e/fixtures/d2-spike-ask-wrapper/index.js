// Spike fixture for the D2 timeout question: can a plugin loaded with
// `dsh plugin --profile acp add` extend the 60 s MCP tool-call timeout for
// `ask_operator` only, without modifying the installed dsh package?
//
// It wraps `Client.prototype.callTool` from `@modelcontextprotocol/client`,
// declared as a peer dependency so dsh's profile resolution routes it to the
// copy installed with dsh (the same module instance dsh-mcp-client uses).
import { appendFileSync } from "node:fs";
import * as sdk from "@modelcontextprotocol/client";

export const name = "d2-spike-ask-wrapper";

const ASK_TIMEOUT_MS = Number(process.env.D2_SPIKE_ASK_TIMEOUT_MS ?? 120000);

function log(line) {
  const file = process.env.D2_SPIKE_LOG;
  if (file) appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
}

export function apply() {
  log(`apply; sdk=${import.meta.resolve("@modelcontextprotocol/client")}`);
  const proto = sdk.Client.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(proto, "callTool");
  if (
    !descriptor ||
    typeof descriptor.value !== "function" ||
    !descriptor.writable
  ) {
    log("self-check failed: Client.prototype.callTool missing or not writable");
    return;
  }
  const original = descriptor.value;
  proto.callTool = function callTool(params, options) {
    if (params && params.name === "ask_operator") {
      const next = { ...(options ?? {}), timeout: ASK_TIMEOUT_MS };
      log(`ask_operator: timeout ${options?.timeout} -> ${next.timeout}`);
      return original.call(this, params, next);
    }
    return original.call(this, params, options);
  };
  log("installed wrapper");
}
