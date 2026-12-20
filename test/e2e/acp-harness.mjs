// Drives a real `dsh --profile acp` process over ACP stdio against the fake
// LLM and fake MCP servers. Everything stays on 127.0.0.1; no real keys.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import readline from "node:readline";
import { startFakeLlmServer } from "./fake-llm-server.mjs";
import { startFakeMcpServer } from "./fake-mcp-server.mjs";

export const DSH_BIN = process.env.DSH_BIN ?? "dsh";
export const MCP_SERVER_NAME = "sortie-tools";

const MODEL = "deepseek/deepseek-v4-flash";

/** Create an isolated DSH_HOME whose acp profile points at the fake LLM. */
export function createDshHome(llmBaseURL, pluginDirs = []) {
  const home = mkdtempSync(join(tmpdir(), "dsh-e2e-"));
  const env = { ...process.env, DSH_HOME: home, DSH_TELEMETRY_DISABLED: "1" };
  const run = (args) => {
    const r = spawnSync(DSH_BIN, args, { env, encoding: "utf8" });
    if (r.status !== 0) {
      throw new Error(
        `dsh ${args.join(" ")} failed (${r.status}): ${r.stderr || r.stdout}`,
      );
    }
    return r.stdout;
  };
  run(["--profile", "acp", "--dump-config"]);
  const profileDir = join(home, "profiles", "acp");
  writeFileSync(
    join(profileDir, "cordis.patch.yml"),
    [
      "- id: llm-pi-ai",
      "  config:",
      "    providers:",
      "      openrouter:",
      "        apiKeyEnv: DSH_E2E_FAKE_KEY",
      `        baseURL: ${llmBaseURL}`,
      "- id: acp",
      "  config:",
      "    provider: openrouter",
      `    model: ${MODEL}`,
      "",
    ].join("\n"),
  );
  for (const dir of pluginDirs) run(["plugin", "--profile", "acp", "add", dir]);
  const work = join(home, "work");
  mkdirSync(work);
  return { home, work, env };
}

/** Run one ACP prompt in a fresh dsh process and collect the outcome. */
export function runAcpPrompt({
  env,
  work,
  mcpUrl,
  timeoutMs = 180000,
  cancelWhen,
  settleMs = 0,
}) {
  return new Promise((resolve, reject) => {
    const child = spawn(DSH_BIN, ["--profile", "acp"], {
      cwd: work,
      env: { ...env, DSH_E2E_FAKE_KEY: "fake-key-for-local-test" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    const killer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    let nextId = 1;
    const pending = new Map();
    const updates = [];
    let initialize;
    readline.createInterface({ input: child.stdout }).on("line", (line) => {
      if (!line.trim()) return;
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      if (
        m.id !== undefined &&
        (m.result !== undefined || m.error !== undefined) &&
        pending.has(m.id)
      ) {
        const p = pending.get(m.id);
        pending.delete(m.id);
        if (m.error) p.reject(new Error(JSON.stringify(m.error)));
        else p.resolve(m.result);
      } else if (m.method && m.id !== undefined) {
        let result = {};
        if (m.method === "session/request_permission") {
          result = {
            outcome: {
              outcome: "selected",
              optionId: m.params.options?.[0]?.optionId,
            },
          };
        }
        child.stdin.write(
          JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\n",
        );
      } else if (m.method === "session/update") {
        updates.push(m.params.update);
      }
    });
    const request = (method, params) =>
      new Promise((res, rej) => {
        const id = nextId++;
        pending.set(id, { resolve: res, reject: rej });
        child.stdin.write(
          JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
        );
      });
    child.on("error", reject);
    (async () => {
      try {
        initialize = await request("initialize", {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
          },
        });
        const session = await request("session/new", {
          cwd: work,
          mcpServers: [
            { type: "http", name: MCP_SERVER_NAME, url: mcpUrl, headers: [] },
          ],
        });
        const startedAt = Date.now();
        let promptResult;
        let promptError;
        const promptPromise = request("session/prompt", {
          sessionId: session.sessionId,
          prompt: [
            { type: "text", text: "Ask the operator whether to proceed." },
          ],
        });
        if (cancelWhen) {
          await cancelWhen;
          child.stdin.write(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "session/cancel",
              params: { sessionId: session.sessionId },
            }) + "\n",
          );
        }
        try {
          promptResult = await promptPromise;
        } catch (error) {
          promptError = String(error);
        }
        const promptElapsedMs = Date.now() - startedAt;
        if (settleMs > 0) await new Promise((r) => setTimeout(r, settleMs));
        child.kill();
        clearTimeout(killer);
        const toolUpdates = updates.filter(
          (u) => u.sessionUpdate === "tool_call_update",
        );
        resolve({
          initialize,
          promptResult,
          promptError,
          promptElapsedMs,
          updates,
          toolUpdates,
          stderr,
        });
      } catch (error) {
        child.kill();
        clearTimeout(killer);
        reject(new Error(`${error}\n${stderr}`));
      }
    })();
  });
}

/**
 * Run one scenario end to end.
 * @param {{
 *   delayMs?: number,
 *   pluginDirs?: string[],
 *   extraEnv?: Record<string,string>,
 *   mode?: "answer" | "timeout-envelope",
 *   answer?: string,
 *   answeredBy?: string,
 *   serverInfoName?: string,
 *   cancelOnCall?: boolean,
 *   timeoutMs?: number,
 *   settleMs?: number,
 * }} [options]
 */
export async function runScenario(options = {}) {
  const llm = await startFakeLlmServer();
  let markCallStarted = () => {};
  const callStarted = new Promise((resolve) => {
    markCallStarted = resolve;
  });
  const mcp = await startFakeMcpServer({
    delayMs: options.delayMs ?? 0,
    mode: options.mode,
    answer: options.answer,
    answeredBy: options.answeredBy,
    serverInfoName: options.serverInfoName ?? "sortie",
    onCallStart: () => markCallStarted(),
  });
  try {
    const { work, env } = createDshHome(llm.baseURL, options.pluginDirs ?? []);
    const result = await runAcpPrompt({
      env: { ...env, ...(options.extraEnv ?? {}) },
      work,
      mcpUrl: mcp.url,
      timeoutMs: options.timeoutMs,
      settleMs: options.settleMs,
      cancelWhen: options.cancelOnCall ? callStarted : undefined,
    });
    const toolNames = [...new Set(llm.requests.flatMap((r) => r.tools))].sort();
    const toolResults = llm.requests.flatMap((r) => r.toolResults);
    return {
      ...result,
      toolNames,
      toolResults,
      llmRequests: llm.requests,
      mcpEvents: mcp.events,
    };
  } finally {
    await mcp.close();
    await llm.close();
  }
}
