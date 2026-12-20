/**
 * Cordis plugin that raises the MCP client timeout for `ask_operator` only.
 *
 * dsh's MCP client passes a 60s `timeout` on every `Client.callTool`. This
 * plugin wraps that prototype once, reference-counts each activation, and
 * restores the original method when the last fiber disposes.
 */

import Schema from "@deepseek-ai/schemastery";
import { loadClientModule, type LoadedClientModule } from "./client-module.js";

export {
  findDshPackageRoot,
  loadClientModule,
  resetClientModuleCache,
  resolveHostClientModule,
} from "./client-module.js";

/** Plugin name registered with the dsh Cordis loader. */
export const name = "dsh-ask-operator";

/**
 * Default wait, slightly above a 30 minute operator question so the
 * orchestrator answers before the MCP client aborts.
 */
export const DEFAULT_TIMEOUT_MS = 1_860_000;

/** Prompt placement used by dsh for MCP server sections. */
const MCP_SERVERS_ORDER = 3100;

const STATE_KEY = Symbol.for("dsh-ask-operator.wrapper-state");

/** Caller options forwarded to `Client.callTool`. Only known fields are read. */
interface CallOptions {
  timeout?: number;
  maxTotalTimeout?: number;
  resetTimeoutOnProgress?: boolean;
  signal?: AbortSignal;
  [key: string]: unknown;
}

/** Runtime configuration. Cordis fills defaults through {@link Config}. */
export interface Config {
  /** Floor for `timeout` and `maxTotalTimeout` on the target tool. */
  timeoutMs: number;
  /** MCP tool name whose calls wait longer. Other tools are unchanged. */
  toolName: string;
  /**
   * MCP `serverInfo.name` values that receive the longer wait.
   * An empty list allows every server.
   */
  servers: string[];
  /**
   * Floor for `maxTotalTimeout`. The effective ceiling is at least the
   * per-call `timeout`, so a smaller value cannot abort the wait early.
   */
  maxTotalTimeoutMs?: number;
  /**
   * When set, forwarded as `resetTimeoutOnProgress`. When omitted, the
   * caller's value is left as it was.
   */
  resetTimeoutOnProgress?: boolean;
}

export const Config: Schema<Partial<Config>, Config> = Schema.object({
  timeoutMs: Schema.number()
    .min(1)
    .default(DEFAULT_TIMEOUT_MS)
    .description(
      "Minimum MCP timeout in milliseconds for the target tool. The default is 31 minutes.",
    ),
  toolName: Schema.string()
    .pattern(/^[A-Za-z0-9_-]{1,64}$/)
    .default("ask_operator")
    .description("MCP tool name that receives the longer timeout."),
  servers: Schema.array(Schema.string().pattern(/^[A-Za-z0-9_-]{1,32}$/))
    .default(["sortie", "sortie-tools"])
    .description(
      "MCP serverInfo names allowed to use the longer timeout. An empty list allows every server.",
    ),
  maxTotalTimeoutMs: Schema.number()
    .min(1)
    .description(
      "Minimum maxTotalTimeout in milliseconds. Defaults to the effective per-call timeout.",
    ),
  resetTimeoutOnProgress: Schema.boolean().description(
    "When set, overrides resetTimeoutOnProgress for the target tool.",
  ),
}) as Schema<Partial<Config>, Config>;

interface Diagnostic {
  event: "ask-operator.timeout-wrapper" | "ask-operator.prompt";
  status: "ok" | "error";
  reason?: string;
  toolName?: string;
  timeoutMs?: number;
  servers?: readonly string[];
  reportedServer?: string;
  moduleUrl?: string;
}

export interface PluginContext {
  logger?: {
    info?: (message: string, detail?: Diagnostic) => void;
    warn?: (message: string, detail?: Diagnostic) => void;
    error?: (message: string, detail?: Diagnostic) => void;
  };
  inject?: (
    deps: readonly string[],
    callback: (ctx: PluginContext) => void,
  ) => unknown;
  systemPrompt?: {
    section: (section: {
      name: string;
      order: number;
      text: string;
      interpolate?: boolean;
      retirement?: string;
    }) => () => void;
    getSectionOrder?: (sectionName: string) => number;
  };
  effect?: (execute: () => () => void) => unknown;
}

interface Registration {
  toolName: string;
  servers: readonly string[];
  timeoutMs: number;
  maxTotalTimeoutMs?: number;
  resetTimeoutOnProgress?: boolean;
  warn: (message: string, detail: Diagnostic) => void;
}

interface WrapperState {
  original?: (this: unknown, params: unknown, options?: CallOptions) => unknown;
  wrapper?: (this: unknown, params: unknown, options?: CallOptions) => unknown;
  registrations: Set<Registration>;
  skippedServers: Set<string>;
}

type CallToolFunction = (
  this: unknown,
  params: unknown,
  options?: CallOptions,
) => unknown;

function state(): WrapperState {
  const target = globalThis as typeof globalThis & {
    [STATE_KEY]?: WrapperState;
  };
  return (target[STATE_KEY] ??= {
    registrations: new Set(),
    skippedServers: new Set(),
  });
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function report(
  ctx: PluginContext,
  level: "info" | "warn",
  message: string,
  detail: Diagnostic,
): void {
  const logger = ctx.logger;
  const method = logger?.[level];
  if (typeof method === "function") {
    method.call(logger, message, detail);
    return;
  }
  if (level === "info") console.info(message, detail);
  else console.warn(message, detail);
}

function readToolName(params: unknown): string | undefined {
  if (!params || typeof params !== "object") return undefined;
  const toolName = (params as { name?: unknown }).name;
  return typeof toolName === "string" ? toolName : undefined;
}

function readServerName(client: unknown): string | undefined {
  if (!client || (typeof client !== "object" && typeof client !== "function")) {
    return undefined;
  }
  const read = (client as { getServerVersion?: unknown }).getServerVersion;
  if (typeof read !== "function") return undefined;
  try {
    const info = read.call(client) as { name?: unknown } | null | undefined;
    return info && typeof info.name === "string" && info.name.length > 0
      ? info.name
      : undefined;
  } catch {
    return undefined;
  }
}

function serverDecision(
  client: unknown,
  reg: Registration,
): { allowed: true } | { allowed: false; reported: string } {
  if (reg.servers.length === 0) return { allowed: true };
  const reported = readServerName(client);
  if (reported === undefined || reg.servers.includes(reported)) {
    return { allowed: true };
  }
  return { allowed: false, reported };
}

function warnBlockedServer(reg: Registration, reported: string): void {
  const key = `${reg.toolName}\0${reported}`;
  const shared = state();
  if (shared.skippedServers.has(key)) return;
  shared.skippedServers.add(key);
  reg.warn(
    `dsh-ask-operator: ERROR: ${reg.toolName} on MCP server ${JSON.stringify(reported)} is outside the server allowlist, so this call keeps its existing timeout`,
    {
      event: "ask-operator.timeout-wrapper",
      status: "error",
      reason: "server-not-allowed",
      toolName: reg.toolName,
      servers: reg.servers,
      reportedServer: reported,
    },
  );
}

function selectRegistration(
  client: unknown,
  params: unknown,
): Registration | undefined {
  const toolName = readToolName(params);
  if (toolName === undefined) return undefined;
  let selected: Registration | undefined;
  let blocked: { reg: Registration; reported: string } | undefined;
  for (const reg of state().registrations) {
    if (reg.toolName !== toolName) continue;
    const decision = serverDecision(client, reg);
    if (decision.allowed) {
      if (!selected || reg.timeoutMs > selected.timeoutMs) selected = reg;
      continue;
    }
    blocked ??= { reg, reported: decision.reported };
  }
  if (!selected && blocked) warnBlockedServer(blocked.reg, blocked.reported);
  return selected;
}

function extendOptions(
  options: CallOptions | undefined,
  reg: Registration,
): CallOptions {
  const timeout = Math.max(reg.timeoutMs, finite(options?.timeout) ?? 0);
  const maxTotalTimeout = Math.max(
    timeout,
    finite(reg.maxTotalTimeoutMs) ?? 0,
    finite(options?.maxTotalTimeout) ?? 0,
  );
  const next: CallOptions = { ...(options ?? {}), timeout, maxTotalTimeout };
  if (typeof reg.resetTimeoutOnProgress === "boolean") {
    next.resetTimeoutOnProgress = reg.resetTimeoutOnProgress;
  }
  return next;
}

function callToolDescriptor(proto: object): PropertyDescriptor | undefined {
  return Object.getOwnPropertyDescriptor(proto, "callTool");
}

/** Startup self-check for `Client.prototype.callTool`, or any stand-in prototype. */
export function inspectCallTool(
  proto: object,
): { ok: true } | { ok: false; reason: string } {
  const desc = callToolDescriptor(proto);
  if (!desc || typeof desc.value !== "function") {
    return wrapperFailure("Client.prototype.callTool is missing");
  }
  if (desc.writable !== true || desc.configurable !== true) {
    return wrapperFailure(
      "Client.prototype.callTool is not writable and configurable",
    );
  }
  return { ok: true };
}

function wrapperFailure(reason: string): { ok: false; reason: string } {
  return { ok: false, reason };
}

/**
 * Install the shared prototype wrapper, or report why it cannot be installed.
 * A wrapper that is already ours is reused so reloads do not stack.
 */
function ensureWrapper(
  proto: object,
): { ok: true } | { ok: false; reason: string } {
  const shared = state();
  let desc = callToolDescriptor(proto);
  if (
    shared.registrations.size === 0 &&
    shared.wrapper &&
    desc?.value === shared.wrapper &&
    shared.original
  ) {
    (proto as { callTool: CallToolFunction }).callTool = shared.original;
    shared.wrapper = undefined;
    shared.original = undefined;
    desc = callToolDescriptor(proto);
  }
  if (shared.wrapper && desc?.value === shared.wrapper) return { ok: true };
  const inspection = inspectCallTool(proto);
  if (!inspection.ok || !desc || typeof desc.value !== "function") {
    return inspection.ok
      ? wrapperFailure("Client.prototype.callTool is missing")
      : inspection;
  }
  const original = desc.value as CallToolFunction;
  const wrapper: CallToolFunction = function callTool(params, options) {
    const selected = selectRegistration(this, params);
    const current = state().original ?? original;
    if (!selected) return current.call(this, params, options);
    return current.call(this, params, extendOptions(options, selected));
  };
  try {
    Object.defineProperty(proto, "callTool", {
      value: wrapper,
      writable: true,
      configurable: true,
      enumerable: desc.enumerable === true,
    });
  } catch (error) {
    return wrapperFailure(
      error instanceof Error ? error.message : "assignment failed",
    );
  }
  const after = callToolDescriptor(proto);
  if (
    after?.value !== wrapper ||
    after.writable !== true ||
    after.configurable !== true
  ) {
    try {
      Object.defineProperty(proto, "callTool", {
        value: original,
        writable: true,
        configurable: true,
        enumerable: desc.enumerable === true,
      });
    } catch {
      // The caller logs the failed self-check and leaves the prototype as it is.
    }
    return wrapperFailure(
      "Client.prototype.callTool was not wrapped after assignment",
    );
  }
  shared.original = original;
  shared.wrapper = wrapper;
  return { ok: true };
}

function restoreIfIdle(proto: object): void {
  const shared = state();
  if (shared.registrations.size > 0) return;
  const desc = callToolDescriptor(proto);
  if (shared.wrapper && desc?.value === shared.wrapper && shared.original) {
    Object.defineProperty(proto, "callTool", {
      value: shared.original,
      writable: true,
      configurable: true,
      enumerable: desc.enumerable === true,
    });
  }
  shared.original = undefined;
  shared.wrapper = undefined;
  shared.skippedServers.clear();
}

function resolveConfig(input: Config): RegistrationConfig {
  const parsed = Config(input) as Config;
  return {
    timeoutMs: parsed.timeoutMs,
    toolName: parsed.toolName,
    servers: Array.isArray(parsed.servers) ? [...parsed.servers] : [],
    maxTotalTimeoutMs: finite(parsed.maxTotalTimeoutMs),
    resetTimeoutOnProgress:
      typeof parsed.resetTimeoutOnProgress === "boolean"
        ? parsed.resetTimeoutOnProgress
        : undefined,
  };
}

interface RegistrationConfig {
  timeoutMs: number;
  toolName: string;
  servers: string[];
  maxTotalTimeoutMs?: number;
  resetTimeoutOnProgress?: boolean;
}

function publicToolNames(
  config: Pick<Config, "toolName" | "servers">,
): string[] {
  const servers = config.servers.length > 0 ? config.servers : ["<server>"];
  return servers.map((server) => `mcp__${server}__${config.toolName}`);
}

/** Prompt text teaching the model how to call the operator tool. */
export function askOperatorPrompt(
  config: Pick<Config, "toolName" | "servers">,
): string {
  const tools = publicToolNames(config)
    .map((tool) => `\`${tool}\``)
    .join(" or ");
  return [
    `If ${tools} is available and you need a human operator to decide or clarify, call it and wait.`,
    "Pass { question, choices?, context? }: question is required; choices and context are optional.",
    "The call blocks until an answer arrives or the wait times out.",
    'The tool text is a JSON envelope: success: true carries data.answer, and success: false carries error.kind of "timeout", "cancelled", or "invalid_input".',
    'If error.kind is "timeout", stop cleanly and report that you are waiting for operator input. Do not retry in a loop.',
    'If error.kind is "cancelled", stop.',
    'If error.kind is "invalid_input", fix the arguments once and do not loop.',
  ].join(" ");
}

function registerPrompt(ctx: PluginContext, config: RegistrationConfig): void {
  const attach = (inner: PluginContext): void => {
    const prompt = inner.systemPrompt;
    if (!prompt || typeof prompt.section !== "function") {
      report(
        ctx,
        "warn",
        "dsh-ask-operator: ERROR: systemPrompt.section is unavailable, so the operator prompt was not registered",
        {
          event: "ask-operator.prompt",
          status: "error",
          reason: "systemPrompt.section is unavailable",
        },
      );
      return;
    }
    const order =
      typeof prompt.getSectionOrder === "function"
        ? prompt.getSectionOrder("MCP_SERVERS")
        : MCP_SERVERS_ORDER;
    prompt.section({
      name: "ask-operator",
      order,
      interpolate: false,
      text: askOperatorPrompt(config),
      retirement: "The ask-operator instructions no longer apply.",
    });
  };
  if (typeof ctx.inject === "function") {
    ctx.inject(["systemPrompt"], attach);
    return;
  }
  attach(ctx);
}

function warnIfOutsideDshTree(
  ctx: PluginContext,
  loaded: LoadedClientModule,
): void {
  if (!loaded.dshRoot || loaded.insideDshTree) return;
  report(
    ctx,
    "warn",
    `dsh-ask-operator: ERROR: resolved ${loaded.moduleUrl} is outside the dsh module tree at ${loaded.dshRoot}`,
    {
      event: "ask-operator.timeout-wrapper",
      status: "error",
      reason: "client module is outside the dsh module tree",
      moduleUrl: loaded.moduleUrl,
    },
  );
}

/**
 * Extend the MCP timeout for the configured tool and register its prompt.
 * A failed self-check is logged and leaves `callTool` unchanged.
 *
 * Cordis waits for an `async` `apply` before the fiber becomes active, so the
 * host `Client` is loaded and wrapped before ACP sessions mount MCP servers.
 */
export async function apply(ctx: PluginContext, config: Config): Promise<void> {
  const resolved = resolveConfig(config);
  let loaded: LoadedClientModule;
  try {
    loaded = await loadClientModule();
  } catch (error) {
    report(
      ctx,
      "warn",
      "dsh-ask-operator: ERROR: @modelcontextprotocol/client could not be loaded, so ask_operator keeps the default MCP timeout",
      {
        event: "ask-operator.timeout-wrapper",
        status: "error",
        reason:
          error instanceof Error ? error.message : "client module load failed",
        toolName: resolved.toolName,
        timeoutMs: resolved.timeoutMs,
      },
    );
    try {
      registerPrompt(ctx, resolved);
    } catch (promptError) {
      report(
        ctx,
        "warn",
        "dsh-ask-operator: ERROR: the operator prompt section was not registered",
        {
          event: "ask-operator.prompt",
          status: "error",
          reason:
            promptError instanceof Error
              ? promptError.message
              : "prompt registration failed",
        },
      );
    }
    return;
  }
  warnIfOutsideDshTree(ctx, loaded);
  const proto = loaded.Client.prototype;
  const moduleUrl = loaded.moduleUrl;
  if (typeof ctx.effect !== "function") {
    report(
      ctx,
      "warn",
      "dsh-ask-operator: ERROR: the plugin context has no effect() disposer, so Client.prototype.callTool was not wrapped",
      {
        event: "ask-operator.timeout-wrapper",
        status: "error",
        reason: "context has no effect() disposer",
        toolName: resolved.toolName,
        timeoutMs: resolved.timeoutMs,
        moduleUrl,
      },
    );
  } else {
    const registration: Registration = {
      ...resolved,
      warn: (message, detail) => report(ctx, "warn", message, detail),
    };
    state().registrations.add(registration);
    const outcome = ensureWrapper(proto);
    if (!outcome.ok) {
      state().registrations.delete(registration);
      restoreIfIdle(proto);
      report(
        ctx,
        "warn",
        `dsh-ask-operator: ERROR: ${outcome.reason}; ${resolved.toolName} keeps the default MCP timeout`,
        {
          event: "ask-operator.timeout-wrapper",
          status: "error",
          reason: outcome.reason,
          toolName: resolved.toolName,
          timeoutMs: resolved.timeoutMs,
          servers: resolved.servers,
          moduleUrl,
        },
      );
    } else {
      let released = false;
      const release = (): void => {
        if (released) return;
        released = true;
        state().registrations.delete(registration);
        restoreIfIdle(proto);
      };
      try {
        ctx.effect(() => release);
      } catch (error) {
        release();
        report(
          ctx,
          "warn",
          "dsh-ask-operator: ERROR: dispose registration failed, so the timeout wrapper was removed",
          {
            event: "ask-operator.timeout-wrapper",
            status: "error",
            reason: error instanceof Error ? error.message : "effect() failed",
            toolName: resolved.toolName,
            moduleUrl,
          },
        );
      }
      if (!released) {
        report(
          ctx,
          "info",
          `dsh-ask-operator: wrapped Client.prototype.callTool for ${resolved.toolName} from ${moduleUrl}`,
          {
            event: "ask-operator.timeout-wrapper",
            status: "ok",
            toolName: resolved.toolName,
            timeoutMs: resolved.timeoutMs,
            servers: resolved.servers,
            moduleUrl,
          },
        );
      }
    }
  }
  try {
    registerPrompt(ctx, resolved);
  } catch (error) {
    report(
      ctx,
      "warn",
      "dsh-ask-operator: ERROR: the operator prompt section was not registered",
      {
        event: "ask-operator.prompt",
        status: "error",
        reason:
          error instanceof Error ? error.message : "prompt registration failed",
      },
    );
  }
}
