import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error -- plain ESM harness without type declarations
import { runScenario } from "./acp-harness.mjs";

const packageDir = fileURLToPath(
  new URL("../../packages/dsh-ask-operator", import.meta.url),
);
const TOOL = "mcp__sortie-tools__ask_operator";

interface Scenario {
  toolNames: string[];
  toolResults: unknown[];
  promptElapsedMs: number;
  promptError?: string;
  promptResult?: { stopReason?: string };
  stderr: string;
  llmRequests: Array<{ systemText: string; toolResults: unknown[] }>;
  mcpEvents: Array<{ kind: string; elapsedMs?: number; name?: string }>;
}

const text = (r: Scenario) => r.toolResults.map(String).join("\n");
const calls = (r: Scenario) =>
  r.mcpEvents.filter((event) => event.kind === "call-start");

beforeAll(() => {
  const built = join(packageDir, "dist", "index.js");
  if (existsSync(built)) return;
  const result = spawnSync("pnpm", ["--filter", "dsh-ask-operator", "build"], {
    cwd: fileURLToPath(new URL("../..", import.meta.url)),
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new Error(result.stderr || result.stdout || "plugin build failed");
  }
});

describe("d2 e2e: production dsh-ask-operator bundle", () => {
  it("delivers the timeout envelope once and finishes the turn", async () => {
    const r = (await runScenario({
      mode: "timeout-envelope",
      pluginDirs: [packageDir],
      timeoutMs: 20_000,
    })) as Scenario;
    expect(r.promptError).toBeUndefined();
    expect(r.stderr).not.toContain("did not activate");
    expect(r.toolNames).toContain(TOOL);
    expect(calls(r)).toHaveLength(1);
    expect(text(r)).toContain('"success":false');
    expect(text(r)).toContain('"kind":"timeout"');
    expect(text(r)).not.toContain("REQUEST_TIMEOUT");
    expect(r.llmRequests.length).toBe(2);
    expect(r.promptElapsedMs).toBeLessThan(10_000);
  }, 20_000);

  it("aborts a pending ask_operator when the ACP turn is cancelled", async () => {
    const r = (await runScenario({
      delayMs: 30_000,
      pluginDirs: [packageDir],
      cancelOnCall: true,
      // dsh writes notifications/cancelled just after the ACP stopReason.
      settleMs: 1_000,
      timeoutMs: 20_000,
    })) as Scenario;
    expect(r.promptResult?.stopReason).toBe("cancelled");
    expect(calls(r)).toHaveLength(1);
    expect(r.mcpEvents.some((event) => event.kind === "call-answered")).toBe(
      false,
    );
    expect(r.mcpEvents.some((event) => event.kind === "cancelled")).toBe(true);
    expect(r.promptElapsedMs).toBeLessThan(10_000);
    expect(text(r)).not.toContain('"success":true');
  }, 20_000);

  it("sends the ask-operator prompt section to the model", async () => {
    const r = (await runScenario({
      delayMs: 50,
      pluginDirs: [packageDir],
      timeoutMs: 20_000,
    })) as Scenario;
    const system = r.llmRequests
      .map((request) => request.systemText)
      .join("\n");
    expect(system).toContain(TOOL);
    expect(system).toContain("error.kind");
    expect(system).toContain("Do not retry in a loop");
    expect(text(r)).toContain('"success":true');
    expect(text(r)).toContain('"answered_by":"fake-operator"');
    expect(r.promptElapsedMs).toBeLessThan(10_000);
  }, 20_000);

  describe.runIf(process.env.D2_E2E_LONG === "1")(
    "beyond the 60 s default",
    () => {
      it("returns an answer that arrives after 65 s", async () => {
        const r = (await runScenario({
          delayMs: 65_000,
          answer: "proceed",
          answeredBy: "operator-65",
          pluginDirs: [packageDir],
          timeoutMs: 120_000,
        })) as Scenario;
        expect(r.promptError).toBeUndefined();
        expect(text(r)).toContain('"success":true');
        expect(text(r)).toContain('"answer":"proceed"');
        expect(text(r)).toContain('"answered_by":"operator-65"');
        expect(text(r)).not.toContain("REQUEST_TIMEOUT");
        expect(r.promptElapsedMs).toBeGreaterThan(64_000);
        expect(r.promptElapsedMs).toBeLessThan(90_000);
        const answered = r.mcpEvents.find(
          (event) => event.kind === "call-answered",
        );
        expect(answered?.elapsedMs).toBeGreaterThan(64_000);
      }, 150_000);
    },
  );
});
