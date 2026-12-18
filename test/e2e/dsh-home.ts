/**
 * Creates an isolated DSH_HOME with an `acp` profile whose OpenRouter route
 * points at a local fake server, and optionally installs plugin bundles with
 * `dsh plugin --profile acp add`.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface TestHomeOptions {
  /** Provider baseURL, e.g. the fake server's `baseURL`. */
  baseURL: string;
  provider?: string;
  model?: string;
  dshBin?: string;
  /** Absolute paths of plugin bundle directories to add to the profile. */
  plugins?: string[];
  /** Extra YAML appended to the profile patch. */
  extraPatch?: string;
}

export interface TestHome {
  dshHome: string;
  workspace: string;
  root: string;
  env: NodeJS.ProcessEnv;
}

export function createTestHome(opts: TestHomeOptions): TestHome {
  const provider = opts.provider ?? "openrouter";
  const model = opts.model ?? "deepseek/deepseek-v4-flash";
  const dshBin = opts.dshBin ?? "dsh";
  const root = mkdtempSync(join(tmpdir(), "dsh-e2e-"));
  const dshHome = join(root, "home");
  const workspace = join(root, "workspace");
  mkdirSync(dshHome, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DSH_HOME: dshHome,
    DSH_TELEMETRY_DISABLED: "1",
    // Synthetic credential; the fake server never checks it.
    OPENROUTER_API_KEY: "fake-key-not-real",
  };

  for (const plugin of opts.plugins ?? []) {
    const r = spawnSync(dshBin, ["plugin", "--profile", "acp", "add", plugin], {
      env,
      encoding: "utf8",
    });
    if (r.status !== 0)
      throw new Error(
        `dsh plugin add ${plugin} failed (${r.status}): ${r.stdout}${r.stderr}`,
      );
  }

  const profileDir = join(dshHome, "profiles", "acp");
  mkdirSync(profileDir, { recursive: true });
  const patch = [
    "- id: llm-pi-ai",
    "  config:",
    "    providers:",
    `      ${provider}:`,
    "        apiKeyEnv: OPENROUTER_API_KEY",
    `        baseURL: ${opts.baseURL}`,
    "        models:",
    `          - id: ${model}`,
    "- id: acp",
    "  config:",
    `    provider: ${provider}`,
    `    model: ${model}`,
    opts.extraPatch ?? "",
  ].join("\n");
  writeFileSync(join(profileDir, "cordis.patch.yml"), patch);
  return { dshHome, workspace, root, env };
}
