/**
 * Installs the production `dsh-openrouter-cost` bundle with
 * `dsh plugin --profile acp add` and checks that OpenRouter's exact
 * `usage.cost` lands in `session.v4.jsonl.zstd`.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AcpClient } from "./acp-client.js";
import { createTestHome, type TestHome } from "./dsh-home.js";
import {
  startFakeOpenRouter,
  type FakeOpenRouter,
  type FakeUsage,
} from "./fake-openrouter.js";
import {
  findSessionLogs,
  usageRows,
  type SessionLogRow,
} from "./session-log.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../..");
const plugin = join(root, "packages/dsh-openrouter-cost");
const dshBin = process.env.DSH_BIN ?? "dsh";

interface Expected {
  id: string;
  prompt: string;
  usage: FakeUsage;
  /** Exact cost written to the session row, or `undefined` when none is recorded. */
  cost?: number;
}

const expected: Expected[] = [
  {
    id: "gen-byok-false",
    prompt: "Say the letter A.",
    usage: {
      prompt_tokens: 11,
      completion_tokens: 5,
      total_tokens: 16,
      cost: 0.004215,
      is_byok: false,
    },
    cost: 0.004215,
  },
  {
    id: "gen-byok-omitted",
    prompt: "Say the letter B.",
    usage: {
      prompt_tokens: 8,
      completion_tokens: 4,
      total_tokens: 12,
      cost: 0.2,
    },
    cost: 0.2,
  },
  {
    id: "gen-byok-true",
    prompt: "Say the letter C.",
    usage: {
      prompt_tokens: 6,
      completion_tokens: 3,
      total_tokens: 9,
      cost: 1.5,
      is_byok: true,
    },
  },
];

function responseIdOf(row: SessionLogRow): string | undefined {
  const message = row.data?.message as
    | {
        source?: { replayState?: { response?: { responseId?: string } } };
      }
    | undefined;
  return message?.source?.replayState?.response?.responseId;
}

function usageOf(row: SessionLogRow): Record<string, unknown> | undefined {
  const usage = row.data?.usage;
  return usage && typeof usage === "object"
    ? (usage as Record<string, unknown>)
    : undefined;
}

function streamUsageCosts(row: SessionLogRow): unknown[] {
  const stream = row.data?.stream;
  if (!Array.isArray(stream)) return [];
  return stream
    .map((entry) => {
      const chunk = (
        entry as { chunk?: { type?: string; usage?: { cost?: unknown } } }
      ).chunk;
      return chunk?.type === "usage" ? chunk.usage?.cost : undefined;
    })
    .filter((cost) => cost !== undefined);
}

/** Shape the session-log reader accepts for `data.usage.cost`. */
function isReaderCost(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

describe("dsh-openrouter-cost session log", () => {
  let fake: FakeOpenRouter;
  let home: TestHome;
  let blockedHome: TestHome;
  let sessionId: string;
  let blockedSessionId: string;
  const blockedCost = 9.876543;

  beforeAll(async () => {
    execFileSync(
      "pnpm",
      ["exec", "tsc", "-p", "packages/dsh-openrouter-cost/tsconfig.json"],
      { cwd: root, stdio: "inherit" },
    );
    fake = await startFakeOpenRouter();
    fake.enqueue(
      ...expected.map((item) => ({
        id: item.id,
        text: item.prompt,
        usage: item.usage,
        splitBytes: 11,
      })),
      {
        id: "gen-host-blocked",
        text: "Say the letter D.",
        usage: {
          prompt_tokens: 4,
          completion_tokens: 2,
          total_tokens: 6,
          cost: blockedCost,
          is_byok: false,
        },
        splitBytes: 11,
      },
    );
    home = createTestHome({
      baseURL: fake.baseURL,
      dshBin,
      plugins: [plugin],
    });
    home.env.DSH_OPENROUTER_COST_ALLOWED_HOSTS = "127.0.0.1";
    blockedHome = createTestHome({
      baseURL: fake.baseURL,
      dshBin,
      plugins: [plugin],
    });
    delete blockedHome.env.DSH_OPENROUTER_COST_ALLOWED_HOSTS;
    const client = new AcpClient({
      dshBin,
      cwd: home.workspace,
      env: home.env,
    });
    const blocked = new AcpClient({
      dshBin,
      cwd: blockedHome.workspace,
      env: blockedHome.env,
    });
    try {
      await client.initialize();
      sessionId = await client.newSession(home.workspace);
      for (const item of expected) await client.prompt(sessionId, item.prompt);
      await client.closeSession(sessionId);
    } finally {
      await client.shutdown();
    }
    try {
      await blocked.initialize();
      blockedSessionId = await blocked.newSession(blockedHome.workspace);
      await blocked.prompt(blockedSessionId, "Say the letter D.");
      await blocked.closeSession(blockedSessionId);
    } finally {
      await blocked.shutdown();
    }
  }, 300_000);

  afterAll(async () => {
    await fake?.close();
    if (home && !process.env.D1_SPIKE_KEEP)
      rmSync(home.root, { recursive: true, force: true });
    if (blockedHome && !process.env.D1_SPIKE_KEEP)
      rmSync(blockedHome.root, { recursive: true, force: true });
  });

  it("installs the production bundle", () => {
    const pkg = JSON.parse(
      readFileSync(
        join(home.dshHome, "profiles", "acp", "package.json"),
        "utf8",
      ),
    ) as { dsh: { profile: { bundles: string[] } } };
    expect(pkg.dsh.profile.bundles).toContain("dsh-openrouter-cost");
  });

  it("writes usage.cost for is_byok false and omitted, and omits it when is_byok is true", () => {
    const [log] = findSessionLogs(home.dshHome, sessionId);
    expect(log).toBeDefined();
    expect(log?.path).toMatch(/session\.v4\.jsonl\.zstd$/);
    expect(log!.frames).toBeGreaterThan(1);
    expect(log?.rows.length).toBeGreaterThan(expected.length);
    expect(log?.rows[0]).toMatchObject({ type: "session", version: 4 });
    const rows = usageRows(log!.rows).filter(
      (row) => row.type === "assistant/message",
    );
    expect(rows.length).toBeGreaterThanOrEqual(expected.length);

    for (const item of expected) {
      const row = rows.find((candidate) => responseIdOf(candidate) === item.id);
      expect(row, item.id).toBeDefined();
      const usage = usageOf(row!);
      expect(usage).toMatchObject({
        inputTokens: item.usage.prompt_tokens,
        outputTokens: item.usage.completion_tokens,
        totalTokens: item.usage.total_tokens,
      });
      if (item.cost === undefined) {
        expect(usage?.cost).not.toBe(item.usage.cost);
        if (usage && "cost" in usage)
          expect(isReaderCost(usage.cost)).toBe(true);
      } else {
        expect(usage?.cost).toBe(item.cost);
        expect(isReaderCost(usage?.cost)).toBe(true);
      }
      const streamed = streamUsageCosts(row!);
      if (item.cost === undefined) expect(streamed).toEqual([]);
      else expect(streamed).toContain(item.cost);
    }

    const attempts = usageRows(log!.rows).filter(
      (row) => row.type === "assistant/attempt",
    );
    for (const row of attempts) {
      const id = responseIdOf(row);
      const item = expected.find((candidate) => candidate.id === id);
      if (!item) continue;
      const usage = usageOf(row);
      if (!usage) continue;
      if (item.cost === undefined) {
        expect(usage.cost).not.toBe(item.usage.cost);
        if ("cost" in usage) expect(isReaderCost(usage.cost)).toBe(true);
      } else {
        expect(usage.cost).toBe(item.cost);
        expect(isReaderCost(usage.cost)).toBe(true);
      }
    }
  });

  it("does not record usage.cost when the response host is not allowlisted", () => {
    const [log] = findSessionLogs(blockedHome.dshHome, blockedSessionId);
    expect(log).toBeDefined();
    expect(log?.path).toMatch(/session\.v4\.jsonl\.zstd$/);
    expect(log!.frames).toBeGreaterThanOrEqual(1);
    const rows = usageRows(log!.rows).filter(
      (row) => row.type === "assistant/message",
    );
    const row = rows.find(
      (candidate) => responseIdOf(candidate) === "gen-host-blocked",
    );
    expect(row).toBeDefined();
    const usage = usageOf(row!);
    expect(usage).toMatchObject({ inputTokens: 4, outputTokens: 2 });
    expect(usage?.cost).not.toBe(blockedCost);
    expect(streamUsageCosts(row!)).not.toContain(blockedCost);
    if (usage && "cost" in usage) expect(isReaderCost(usage.cost)).toBe(true);
  });
});
