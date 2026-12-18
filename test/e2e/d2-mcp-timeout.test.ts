import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- plain ESM harness without type declarations
import { runScenario } from "./acp-harness.mjs";

const wrapperDir = fileURLToPath(
  new URL("./fixtures/d2-spike-ask-wrapper", import.meta.url),
);
const TOOL = "mcp__sortie-tools__ask_operator";

interface Scenario {
  toolNames: string[];
  toolResults: unknown[];
  promptElapsedMs: number;
  stderr: string;
  mcpEvents: Array<{ kind: string; elapsedMs?: number }>;
}

const text = (r: Scenario) => r.toolResults.map(String).join("\n");

describe("d2 spike: dsh acp MCP tool name and timeout", () => {
  it("exposes mcp__sortie-tools__ask_operator and not ask_user_question", async () => {
    const r = (await runScenario({ delayMs: 100 })) as Scenario;
    expect(r.toolNames).toContain(TOOL);
    expect(r.toolNames).not.toContain("ask_user_question");
    expect(text(r)).toContain('"answer":"yes"');
  }, 60_000);

  // The >60 s scenarios take about 60-70 s each; opt in with D2_SPIKE_LONG=1.
  describe.runIf(process.env.D2_SPIKE_LONG === "1")(
    "beyond the 60 s default",
    () => {
      it("baseline: aborts ask_operator at about 60 s without the plugin", async () => {
        const r = (await runScenario({ delayMs: 68_000 })) as Scenario;
        expect(r.toolNames).toContain(TOOL);
        expect(text(r)).toContain("REQUEST_TIMEOUT");
        expect(r.promptElapsedMs).toBeGreaterThan(58_000);
        expect(r.promptElapsedMs).toBeLessThan(66_000);
        expect(r.mcpEvents.some((e) => e.kind === "cancelled")).toBe(true);
      }, 150_000);

      it("plugin wrapper: a 68 s ask_operator answer succeeds end to end", async () => {
        const log = join(
          mkdtempSync(join(tmpdir(), "d2-spike-")),
          "plugin.log",
        );
        const r = (await runScenario({
          delayMs: 68_000,
          pluginDirs: [wrapperDir],
          extraEnv: { D2_SPIKE_LOG: log },
        })) as Scenario;
        expect(r.stderr).not.toContain("did not activate");
        expect(text(r)).toContain('"answer":"yes"');
        expect(r.promptElapsedMs).toBeGreaterThan(67_000);
        expect(existsSync(log)).toBe(true);
        const pluginLog = readFileSync(log, "utf8");
        expect(pluginLog).toContain("installed wrapper");
        expect(pluginLog).toContain("ask_operator: timeout 60000 -> 120000");
      }, 150_000);
    },
  );
});
