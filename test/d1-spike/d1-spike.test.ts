/**
 * D1 spike (#3): run the real `dsh --profile acp` against a fake OpenRouter
 * SSE server with the spike probe bundle installed, and check the assumptions
 * dsh-openrouter-cost relies on.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AcpClient } from "../e2e/acp-client.js";
import { createTestHome, type TestHome } from "../e2e/dsh-home.js";
import {
  startFakeOpenRouter,
  type FakeOpenRouter,
} from "../e2e/fake-openrouter.js";
import { findSessionLogs, usageRows } from "../e2e/session-log.js";

const here = dirname(fileURLToPath(import.meta.url));
const prototype = join(here, "prototype-plugin");
const dshBin = process.env.DSH_BIN ?? "dsh";

interface ProbeEntry {
  ev: string;
  [key: string]: unknown;
}

describe("D1 spike: fake OpenRouter SSE harness", () => {
  let fake: FakeOpenRouter;
  let home: TestHome;
  let probeDir: string;
  let probeLog: string;
  let sessionId: string;
  let stopReason: string;
  const responseId = "gen-spike-0001";

  beforeAll(async () => {
    fake = await startFakeOpenRouter({
      id: responseId,
      text: "Hello from fake.",
      usage: {
        prompt_tokens: 11,
        completion_tokens: 5,
        total_tokens: 16,
        cost: 0.012345,
        is_byok: false,
      },
      // Exercise SSE frames split across TCP writes.
      splitBytes: 17,
    });
    home = createTestHome({
      baseURL: fake.baseURL,
      dshBin,
      plugins: [prototype],
    });
    probeDir = mkdtempSync(join(tmpdir(), "d1-spike-"));
    probeLog = join(probeDir, "probe.jsonl");
    const client = new AcpClient({
      dshBin,
      cwd: home.workspace,
      env: { ...home.env, D1_SPIKE_LOG: probeLog },
    });
    try {
      await client.initialize();
      sessionId = await client.newSession(home.workspace);
      stopReason = (await client.prompt(sessionId, "Say hello.")).stopReason;
      await client.closeSession(sessionId);
    } finally {
      await client.shutdown();
    }
  }, 120_000);

  afterAll(async () => {
    await fake?.close();
    if (home && !process.env.D1_SPIKE_KEEP)
      rmSync(home.root, { recursive: true, force: true });
    if (probeDir && !process.env.D1_SPIKE_KEEP)
      rmSync(probeDir, { recursive: true, force: true });
  });

  const probe = (): ProbeEntry[] =>
    readFileSync(probeLog, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as ProbeEntry);

  it("completes the prompt through the fake OpenRouter", () => {
    expect(stopReason).toBe("end_turn");
    const posts = fake.requests.filter((r) => r.method === "POST");
    expect(posts.length).toBeGreaterThanOrEqual(1);
    expect(posts[0]?.url).toBe("/api/v1/chat/completions");
    expect(posts[0]?.responseId).toBe(responseId);
  });

  it("installs the probe bundle with dsh plugin add", () => {
    const pkg = JSON.parse(
      readFileSync(
        join(home.dshHome, "profiles", "acp", "package.json"),
        "utf8",
      ),
    ) as { dsh: { profile: { bundles: string[] } } };
    expect(pkg.dsh.profile.bundles).toContain("d1-spike-prototype");
    expect(probe().some((e) => e.ev === "apply")).toBe(true);
  });

  it("Q1: the plugin's globalThis.fetch wrapper sees pi-ai's streaming response", () => {
    const fetches = probe().filter((e) => e.ev === "fetch");
    const hit = fetches.find((e) =>
      String(e.url).endsWith("/api/v1/chat/completions"),
    );
    expect(hit).toBeDefined();
    expect(hit?.status).toBe(200);
    expect(String(hit?.contentType)).toContain("text/event-stream");
    const cap = probe().find((e) => e.ev === "capture");
    expect(cap?.id).toBe(responseId);
    expect((cap?.usage as { cost: number }).cost).toBe(0.012345);
  });

  it("Q3: x-session-id is sent and equals the ACP session id", () => {
    const post = fake.requests.find((r) => r.method === "POST");
    expect(post?.headers["x-session-id"]).toBe(sessionId);
    const hit = probe()
      .filter((e) => e.ev === "fetch")
      .find((e) => String(e.url).endsWith("/chat/completions"));
    expect(
      (hit?.requestHeaders as Record<string, string>)["x-session-id"],
    ).toBe(sessionId);
    const stream = probe().find((e) => e.ev === "llm/stream");
    expect(stream?.sessionId).toBe(sessionId);
  });

  it("locates and decodes the session log", () => {
    const logs = findSessionLogs(home.dshHome, sessionId);
    expect(logs).toHaveLength(1);
    expect(logs[0]?.path).toMatch(/session\.v4\.jsonl(\.zstd)?$/);
    expect(logs[0]?.rows[0]).toMatchObject({ type: "session", version: 4 });
  });

  it("Q2: the SSE chunk id equals the logged responseId", () => {
    const [log] = findSessionLogs(home.dshHome, sessionId);
    const rows = usageRows(log!.rows).filter(
      (r) => r.type === "assistant/message",
    );
    expect(rows.length).toBeGreaterThanOrEqual(1);
    const data = rows[0]!.data as {
      message: {
        source: { replayState: { response: { responseId: string } } };
      };
    };
    expect(data.message.source.replayState.response.responseId).toBe(
      responseId,
    );
    const match = probe().find((e) => e.ev === "match");
    expect(match?.responseId).toBe(responseId);
    expect(match?.found).toBe(true);
  });

  it("Q4: annotating the usage chunk in llm/stream lands cost in the session log", () => {
    const [log] = findSessionLogs(home.dshHome, sessionId);
    const row = usageRows(log!.rows).find(
      (r) => r.type === "assistant/message",
    );
    const data = row!.data as {
      usage: Record<string, unknown>;
      stream: { chunk?: { type: string; usage?: Record<string, unknown> } }[];
    };
    expect(data.usage).toMatchObject({
      inputTokens: 11,
      outputTokens: 5,
      totalTokens: 16,
      cost: 0.012345,
    });
    const usageChunk = data.stream.find((s) => s.chunk?.type === "usage");
    expect(usageChunk?.chunk?.usage?.cost).toBe(0.012345);
  });

  it("never records credentials in the probe log", () => {
    expect(existsSync(probeLog)).toBe(true);
    expect(readFileSync(probeLog, "utf8")).not.toContain("fake-key-not-real");
    expect(JSON.stringify(fake.requests)).not.toContain("fake-key-not-real");
  });
});
