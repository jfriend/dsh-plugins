import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it } from "vitest";
import {
  apply,
  askOperatorPrompt,
  Config,
  DEFAULT_TIMEOUT_MS,
  findDshPackageRoot,
  inspectCallTool,
  name,
  resetClientModuleCache,
  resolveHostClientModule,
  type PluginContext,
} from "../src/index.js";

const baseline = Object.getOwnPropertyDescriptor(Client.prototype, "callTool");
const cleanups: Array<() => void> = [];

interface Log {
  level: string;
  message: string;
  detail?: { status?: string; reason?: string; moduleUrl?: string };
}

interface Section {
  name: string;
  order: number;
  text: string;
  interpolate?: boolean;
  retirement?: string;
}

interface Mount {
  logs: Log[];
  sections: Section[];
  dispose: () => void;
}

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  if (baseline) Object.defineProperty(Client.prototype, "callTool", baseline);
});

async function mount(
  config?: Partial<Config>,
  options?: { inject?: boolean; systemPrompt?: boolean },
): Promise<Mount> {
  const logs: Log[] = [];
  const sections: Section[] = [];
  const local: Array<() => void> = [];
  const record =
    (level: string) => (message: string, detail?: Log["detail"]) => {
      logs.push({ level, message, detail });
    };
  const ctx: PluginContext = {
    logger: {
      info: record("info"),
      warn: record("warn"),
      error: record("error"),
    },
    effect(execute) {
      const dispose = execute();
      local.push(dispose);
      cleanups.push(dispose);
      return dispose;
    },
  };
  if (options?.systemPrompt !== false) {
    ctx.systemPrompt = {
      getSectionOrder: () => 3100,
      section(section) {
        sections.push(section);
        return () => undefined;
      },
    };
  }
  if (options?.inject !== false) {
    ctx.inject = (_deps, callback) => {
      callback(ctx);
    };
  }
  await apply(ctx, Config(config ?? {}));
  return {
    logs,
    sections,
    dispose() {
      for (const dispose of local.splice(0)) {
        const index = cleanups.indexOf(dispose);
        if (index >= 0) cleanups.splice(index, 1);
        dispose();
      }
    },
  };
}

function installOriginal(
  impl: (this: unknown, params: unknown, options?: object) => unknown,
): void {
  Object.defineProperty(Client.prototype, "callTool", {
    value: impl,
    writable: true,
    configurable: true,
    enumerable: false,
  });
}

describe("dsh-ask-operator", () => {
  it("exports its plugin name and default timeout", () => {
    expect(name).toBe("dsh-ask-operator");
    expect(DEFAULT_TIMEOUT_MS).toBe(1_860_000);
    expect(typeof apply).toBe("function");
  });

  it("fills config defaults and declares the bundle patch", () => {
    const config = Config({});
    expect(config.timeoutMs).toBe(DEFAULT_TIMEOUT_MS);
    expect(config.toolName).toBe("ask_operator");
    expect(config.servers).toEqual(["sortie", "sortie-tools"]);
    expect(config.maxTotalTimeoutMs).toBeUndefined();
    expect(config.resetTimeoutOnProgress).toBeUndefined();

    const pkg = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as {
      dsh?: { bundle?: { patch?: string } };
      peerDependencies?: Record<string, string>;
    };
    expect(pkg.dsh?.bundle?.patch).toBe("./cordis.patch.yml");
    expect(pkg.peerDependencies?.["@modelcontextprotocol/client"]).toBe(
      ">=2.2.0 <3.0.0",
    );
    expect(
      (
        pkg as {
          peerDependenciesMeta?: {
            "@modelcontextprotocol/client"?: { optional?: boolean };
          };
          files?: string[];
          dependencies?: Record<string, string>;
        }
      ).peerDependenciesMeta?.["@modelcontextprotocol/client"]?.optional,
    ).toBe(true);
    expect((pkg as { files?: string[] }).files?.includes("node_modules")).toBe(
      false,
    );
    expect(
      (pkg as { dependencies?: Record<string, string> }).dependencies?.[
        "@modelcontextprotocol/client"
      ],
    ).toBeUndefined();
    const patch = readFileSync(
      new URL("../cordis.patch.yml", import.meta.url),
      "utf8",
    );
    expect(patch).toContain("name: dsh-ask-operator");
    expect(patch).not.toContain("tool-ask-user");
  });

  it("extends ask_operator only and keeps every other tool's options", async () => {
    const calls: Array<{ params: unknown; options: unknown }> = [];
    const original = function (
      this: unknown,
      params: unknown,
      options?: object,
    ) {
      calls.push({ params, options });
      return "done";
    };
    installOriginal(original);
    const mounted = await mount();
    const signal = new AbortController().signal;
    const other = { timeout: 60_000, signal, toolDefinition: { name: "read" } };
    const client = { getServerVersion: () => ({ name: "sortie-tools" }) };

    expect(
      Client.prototype.callTool.call(client, { name: "read" }, other),
    ).toBe("done");
    expect(calls[0]?.options).toBe(other);
    expect(other.timeout).toBe(60_000);

    const ask = {
      timeout: 60_000,
      signal,
      toolDefinition: { name: "ask_operator" },
    };
    Client.prototype.callTool.call(
      client,
      { name: "ask_operator", arguments: { question: "go?" } },
      ask,
    );
    const forwarded = calls[1]?.options as {
      timeout: number;
      maxTotalTimeout: number;
      signal: AbortSignal;
      toolDefinition: unknown;
    };
    expect(forwarded).not.toBe(ask);
    expect(ask.timeout).toBe(60_000);
    expect(forwarded.timeout).toBe(DEFAULT_TIMEOUT_MS);
    expect(forwarded.maxTotalTimeout).toBe(DEFAULT_TIMEOUT_MS);
    expect(forwarded.signal).toBe(signal);
    expect(forwarded.toolDefinition).toBe(ask.toolDefinition);
    expect(calls).toHaveLength(2);
    mounted.dispose();
    expect(Client.prototype.callTool).toBe(original);
  });

  it("uses a custom timeout and keeps a caller timeout that is already longer", async () => {
    const calls: Array<{ timeout?: number; maxTotalTimeout?: number }> = [];
    installOriginal((_params, options) => {
      calls.push(options as { timeout?: number; maxTotalTimeout?: number });
      return undefined;
    });
    const mounted = await mount({
      timeoutMs: 5_000,
      maxTotalTimeoutMs: 9_000,
    });
    const client = { getServerVersion: () => ({ name: "sortie-tools" }) };
    Client.prototype.callTool.call(
      client,
      { name: "ask_operator" },
      { timeout: 1_000, maxTotalTimeout: 100 },
    );
    expect(calls[0]).toEqual({ timeout: 5_000, maxTotalTimeout: 9_000 });
    Client.prototype.callTool.call(
      client,
      { name: "ask_operator" },
      { timeout: 8_000, maxTotalTimeout: 12_000 },
    );
    expect(calls[1]).toEqual({ timeout: 8_000, maxTotalTimeout: 12_000 });
    mounted.dispose();
  });

  it("sets maxTotalTimeout at least as high as timeout so a short ceiling cannot win", async () => {
    const calls: Array<{ timeout?: number; maxTotalTimeout?: number }> = [];
    installOriginal((_params, options) => {
      calls.push(options as { timeout?: number; maxTotalTimeout?: number });
    });
    const mounted = await mount();
    Client.prototype.callTool.call(
      { getServerVersion: () => ({ name: "sortie-tools" }) },
      { name: "ask_operator" },
      { timeout: 60_000, maxTotalTimeout: 1_000 },
    );
    expect(calls[0]?.timeout).toBe(DEFAULT_TIMEOUT_MS);
    expect(calls[0]?.maxTotalTimeout).toBe(DEFAULT_TIMEOUT_MS);
    mounted.dispose();
  });

  it("writes resetTimeoutOnProgress only when config sets it", async () => {
    const calls: object[] = [];
    installOriginal((_params, options) => {
      calls.push(options as object);
    });
    const forced = await mount({ resetTimeoutOnProgress: true });
    Client.prototype.callTool.call(
      { getServerVersion: () => ({ name: "sortie-tools" }) },
      { name: "ask_operator" },
      { timeout: 1, resetTimeoutOnProgress: false },
    );
    expect(calls[0]).toMatchObject({ resetTimeoutOnProgress: true });
    forced.dispose();

    const preserved = await mount();
    const caller = { timeout: 1, resetTimeoutOnProgress: true };
    Client.prototype.callTool.call(
      { getServerVersion: () => ({ name: "sortie-tools" }) },
      { name: "ask_operator" },
      caller,
    );
    expect(calls[1]).toMatchObject({
      resetTimeoutOnProgress: true,
      timeout: DEFAULT_TIMEOUT_MS,
    });
    const bare = { timeout: 1 };
    Client.prototype.callTool.call(
      { getServerVersion: () => ({ name: "sortie-tools" }) },
      { name: "ask_operator" },
      bare,
    );
    expect(calls[2]).not.toHaveProperty("resetTimeoutOnProgress");
    preserved.dispose();
  });

  it("respects the server allowlist and warns once", async () => {
    const calls: unknown[] = [];
    installOriginal((_params, options) => {
      calls.push(options);
    });
    const mounted = await mount();
    const blocked = { timeout: 60_000 };
    const client = { getServerVersion: () => ({ name: "other-server" }) };
    Client.prototype.callTool.call(client, { name: "ask_operator" }, blocked);
    Client.prototype.callTool.call(client, { name: "ask_operator" }, blocked);
    expect(calls[0]).toBe(blocked);
    expect(calls[1]).toBe(blocked);
    const warnings = mounted.logs.filter(
      (entry) => entry.detail?.reason === "server-not-allowed",
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toContain("ERROR");
    expect(warnings[0]?.message).toContain("other-server");

    const allowed = { timeout: 60_000 };
    Client.prototype.callTool.call(
      { getServerVersion: () => ({ name: "sortie-tools" }) },
      { name: "ask_operator" },
      allowed,
    );
    expect(calls[2]).not.toBe(allowed);
    expect((calls[2] as { timeout: number }).timeout).toBe(DEFAULT_TIMEOUT_MS);

    const sortie = { timeout: 60_000 };
    Client.prototype.callTool.call(
      { getServerVersion: () => ({ name: "sortie" }) },
      { name: "ask_operator" },
      sortie,
    );
    expect(calls[3]).not.toBe(sortie);
    expect((calls[3] as { timeout: number }).timeout).toBe(DEFAULT_TIMEOUT_MS);
    mounted.dispose();
  });

  it("allows every server when the allowlist is empty and still extends an unnamed client", async () => {
    const calls: Array<{ timeout?: number }> = [];
    installOriginal((_params, options) => {
      calls.push(options as { timeout?: number });
    });
    const open = await mount({ servers: [] });
    Client.prototype.callTool.call(
      { getServerVersion: () => ({ name: "other-server" }) },
      { name: "ask_operator" },
      { timeout: 1 },
    );
    expect(calls[0]?.timeout).toBe(DEFAULT_TIMEOUT_MS);
    open.dispose();

    const unnamed = await mount();
    Client.prototype.callTool.call(
      {},
      { name: "ask_operator" },
      { timeout: 1 },
    );
    expect(calls[1]?.timeout).toBe(DEFAULT_TIMEOUT_MS);
    unnamed.dispose();
  });

  it("follows a custom tool name and leaves ask_operator untouched", async () => {
    const calls: Array<{ name?: string; options: unknown }> = [];
    installOriginal((params, options) => {
      calls.push({
        name: (params as { name?: string } | null)?.name,
        options,
      });
    });
    const mounted = await mount({ toolName: "ask_human", timeoutMs: 4_000 });
    const client = { getServerVersion: () => ({ name: "sortie-tools" }) };
    const ask = { timeout: 60_000 };
    Client.prototype.callTool.call(client, { name: "ask_operator" }, ask);
    const human = { timeout: 1_000 };
    Client.prototype.callTool.call(client, { name: "ask_human" }, human);
    expect(calls[0]).toEqual({ name: "ask_operator", options: ask });
    expect(calls[1]?.options).not.toBe(human);
    expect((calls[1]?.options as { timeout: number }).timeout).toBe(4_000);
    expect(human.timeout).toBe(1_000);
    mounted.dispose();
  });

  it("installs one wrapper for many activations and restores it on the last dispose", async () => {
    const calls: number[] = [];
    const original = function (
      _params: unknown,
      options?: { timeout?: number },
    ) {
      calls.push(options?.timeout ?? 0);
      return "ok";
    };
    installOriginal(original);
    const low = await mount({ timeoutMs: 5_000 });
    const wrapped = Client.prototype.callTool;
    const high = await mount();
    const again = await mount();
    expect(Client.prototype.callTool).toBe(wrapped);
    const client = { getServerVersion: () => ({ name: "sortie-tools" }) };
    Client.prototype.callTool.call(
      client,
      { name: "ask_operator" },
      { timeout: 1 },
    );
    expect(calls).toEqual([DEFAULT_TIMEOUT_MS]);
    high.dispose();
    again.dispose();
    expect(Client.prototype.callTool).toBe(wrapped);
    Client.prototype.callTool.call(
      client,
      { name: "ask_operator" },
      { timeout: 1 },
    );
    expect(calls).toEqual([DEFAULT_TIMEOUT_MS, 5_000]);
    low.dispose();
    expect(Client.prototype.callTool).toBe(original);
    Client.prototype.callTool.call(
      client,
      { name: "ask_operator" },
      { timeout: 60_000 },
    );
    expect(calls).toEqual([DEFAULT_TIMEOUT_MS, 5_000, 60_000]);

    const reinstalled = await mount({ timeoutMs: 7_000 });
    expect(Client.prototype.callTool).not.toBe(original);
    Client.prototype.callTool.call(
      client,
      { name: "ask_operator" },
      { timeout: 1 },
    );
    expect(calls.at(-1)).toBe(7_000);
    reinstalled.dispose();
    expect(Client.prototype.callTool).toBe(original);
  });

  it("logs a successful self-check against the real client prototype", async () => {
    expect(inspectCallTool(Client.prototype)).toEqual({ ok: true });
    const mounted = await mount();
    const ok = mounted.logs.find((entry) => entry.detail?.status === "ok");
    expect(ok?.level).toBe("info");
    expect(ok?.message).toContain("wrapped Client.prototype.callTool");
    expect(ok?.detail?.moduleUrl).toContain("@modelcontextprotocol/client");
    expect(Client.prototype.callTool).not.toBe(baseline?.value);
    mounted.dispose();
    expect(Client.prototype.callTool).toBe(baseline?.value);
  });

  it("warns and leaves callTool unchanged when the prototype method is missing or not writable", async () => {
    delete (Client.prototype as { callTool?: unknown }).callTool;
    const missing = await mount();
    expect(Client.prototype.callTool).toBeUndefined();
    expect(
      missing.logs.some(
        (entry) => entry.level === "warn" && entry.detail?.status === "error",
      ),
    ).toBe(true);
    expect(
      missing.logs.some((entry) => entry.message.includes("missing")),
    ).toBe(true);
    await expect(
      apply({ effect: () => () => undefined, logger: {} }, Config({})),
    ).resolves.toBeUndefined();
    missing.dispose();

    const fn = function callTool() {
      return "untouched";
    };
    Object.defineProperty(Client.prototype, "callTool", {
      value: fn,
      writable: false,
      configurable: true,
    });
    await expect(mount()).resolves.toBeDefined();
    const locked = await mount();
    expect(Client.prototype.callTool).toBe(fn);
    expect(
      locked.logs.some(
        (entry) =>
          entry.level === "warn" &&
          entry.detail?.status === "error" &&
          entry.message.includes("not writable"),
      ),
    ).toBe(true);
    locked.dispose();
  });

  it("reports a prototype that is not configurable", () => {
    const proto = {};
    Object.defineProperty(proto, "callTool", {
      value() {
        return undefined;
      },
      writable: true,
      configurable: false,
    });
    expect(inspectCallTool(proto)).toEqual({
      ok: false,
      reason: "Client.prototype.callTool is not writable and configurable",
    });
  });

  it("refuses to wrap when the context cannot dispose the install", async () => {
    const original = function originalCall() {
      return "original";
    };
    installOriginal(original);
    const logs: Log[] = [];
    await expect(
      apply(
        {
          logger: {
            warn: (message, detail) =>
              logs.push({ level: "warn", message, detail }),
          },
          systemPrompt: {
            section: () => () => undefined,
          },
        },
        Config({}),
      ),
    ).resolves.toBeUndefined();
    expect(Client.prototype.callTool).toBe(original);
    expect(logs.some((entry) => entry.message.includes("effect()"))).toBe(true);
  });

  it("registers the operator prompt and warns when the prompt service is missing", async () => {
    installOriginal(() => undefined);
    const mounted = await mount();
    const section = mounted.sections[0];
    expect(section?.name).toBe("ask-operator");
    expect(section?.order).toBe(3100);
    expect(section?.interpolate).toBe(false);
    expect(section?.retirement).toContain("no longer apply");
    const text = section?.text ?? "";
    expect(text).toContain("`mcp__sortie__ask_operator`");
    expect(text).toContain("`mcp__sortie-tools__ask_operator`");
    expect(text).toContain("If ");
    expect(text).toContain("is available");
    expect(text).toContain("{ question, choices?, context? }");
    expect(text).toContain("success: true");
    expect(text).toContain("data.answer");
    expect(text).toContain(
      'error.kind of "timeout", "cancelled", or "invalid_input"',
    );
    expect(text).toContain("waiting for operator input");
    expect(text).toContain("Do not retry in a loop");
    expect(text).toBe(askOperatorPrompt(Config({})));
    mounted.dispose();

    const custom = await mount({ toolName: "ask_human", servers: ["ops"] });
    expect(custom.sections[0]?.text).toContain("`mcp__ops__ask_human`");
    custom.dispose();

    const calls: number[] = [];
    installOriginal((_params, options) => {
      calls.push((options as { timeout?: number }).timeout ?? 0);
    });
    const blind = await mount({}, { systemPrompt: false });
    expect(blind.sections).toHaveLength(0);
    expect(
      blind.logs.some(
        (entry) =>
          entry.detail?.reason === "systemPrompt.section is unavailable",
      ),
    ).toBe(true);
    Client.prototype.callTool.call(
      { getServerVersion: () => ({ name: "sortie-tools" }) },
      { name: "ask_operator" },
      { timeout: 1 },
    );
    expect(calls[0]).toBe(DEFAULT_TIMEOUT_MS);
    blind.dispose();
  });

  it("extends ask_operator when serverInfo.name is sortie under the default allowlist", async () => {
    const calls: Array<{ timeout?: number }> = [];
    installOriginal((_params, options) => {
      calls.push(options as { timeout?: number });
    });
    const mounted = await mount();
    Client.prototype.callTool.call(
      { getServerVersion: () => ({ name: "sortie" }) },
      { name: "ask_operator" },
      { timeout: 60_000 },
    );
    expect(calls[0]?.timeout).toBe(DEFAULT_TIMEOUT_MS);
    mounted.dispose();
  });

  it("resolves dsh's @modelcontextprotocol/client even when the plugin directory has its own copy", async () => {
    const dshBin = spawnSync("sh", ["-c", "command -v dsh"], {
      encoding: "utf8",
    }).stdout.trim();
    expect(dshBin.length).toBeGreaterThan(0);
    const dshRoot = findDshPackageRoot(realpathSync(dshBin), process.execPath);
    expect(dshRoot).toBeTruthy();

    const pluginDir = mkdtempSync(join(tmpdir(), "ask-operator-plugin-"));
    const localClient = join(
      pluginDir,
      "node_modules",
      "@modelcontextprotocol",
      "client",
    );
    mkdirSync(dirname(localClient), { recursive: true });
    const workspaceClient = realpathSync(
      fileURLToPath(
        new URL(
          "../node_modules/@modelcontextprotocol/client",
          import.meta.url,
        ),
      ),
    );
    cpSync(workspaceClient, localClient, { recursive: true });

    const previousArgv = process.argv[1];
    process.argv[1] = realpathSync(dshBin);
    resetClientModuleCache();
    try {
      const resolved = resolveHostClientModule();
      expect(
        resolved.source === "dsh-mcp-client" || resolved.source === "dsh",
      ).toBe(true);
      expect(resolved.moduleUrl).toContain("@modelcontextprotocol/client");
      expect(resolved.moduleUrl).not.toContain(pluginDir);
      expect(resolved.insideDshTree).toBe(true);
      expect(resolved.dshRoot).toBe(dshRoot);

      const hostRequire = createRequire(join(dshRoot!, "package.json"));
      const hostPkg = hostRequire.resolve(
        "@deepseek-ai/dsh-mcp-client/package.json",
      );
      const hostClient = (await import(
        resolveHostClientModule().moduleUrl
      )) as { Client: typeof Client };
      expect(hostClient.Client).not.toBe(Client);
      expect(hostPkg).toContain("dsh-mcp-client");
      expect(existsSync(join(localClient, "package.json"))).toBe(true);

      const hostBaseline = Object.getOwnPropertyDescriptor(
        hostClient.Client.prototype,
        "callTool",
      );
      const localBaseline = Object.getOwnPropertyDescriptor(
        Client.prototype,
        "callTool",
      );
      const mounted = await mount();
      expect(hostClient.Client.prototype.callTool).not.toBe(
        hostBaseline?.value,
      );
      expect(Client.prototype.callTool).toBe(localBaseline?.value);
      const ok = mounted.logs.find((entry) => entry.detail?.status === "ok");
      expect(ok?.detail?.moduleUrl).toBe(resolved.moduleUrl);
      expect(ok?.message).toContain(resolved.moduleUrl);
      mounted.dispose();
      if (hostBaseline) {
        Object.defineProperty(
          hostClient.Client.prototype,
          "callTool",
          hostBaseline,
        );
      }
    } finally {
      process.argv[1] = previousArgv;
      resetClientModuleCache();
      rmSync(pluginDir, { recursive: true, force: true });
    }
  });
});
