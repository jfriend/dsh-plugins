import Schema from "@deepseek-ai/schemastery";
import { installFetchCapture } from "./capture.js";
import { ALLOWED_HOSTS_ENV, mergeExtraHosts } from "./hosts.js";
import { CaptureStore } from "./store.js";
import {
  annotateUsageCost,
  type LlmChunk,
  type LlmStreamOptions,
} from "./stream.js";

/** Plugin name registered with the dsh Cordis loader. */
export const name = "dsh-openrouter-cost";

/** Validated plugin configuration. Both host lists are extra hosts. */
export interface Config {
  allowedHosts: string[];
  extraHosts: string[];
  captureTtlMs: number;
  maxCaptures: number;
  awaitTimeoutMs: number;
}

export const Config = Schema.object({
  allowedHosts: Schema.array(Schema.string())
    .default([])
    .description(
      "Extra response hosts, in addition to openrouter.ai and its subdomains.",
    ),
  extraHosts: Schema.array(Schema.string())
    .default([])
    .description(
      "Alias of allowedHosts. Merged with allowedHosts and DSH_OPENROUTER_COST_ALLOWED_HOSTS.",
    ),
  captureTtlMs: Schema.number()
    .min(0)
    .default(5 * 60 * 1000)
    .description("How long an unmatched capture is kept, in milliseconds."),
  maxCaptures: Schema.natural()
    .min(1)
    .default(256)
    .description("Maximum number of captures kept in memory."),
  awaitTimeoutMs: Schema.number()
    .min(0)
    .default(2000)
    .description(
      "How long to wait for a background capture when a stream finishes, in milliseconds.",
    ),
});

/** Subset of the Cordis context this plugin uses. */
export interface PluginContext {
  on(
    event: "llm/stream",
    listener: (
      options: LlmStreamOptions,
      next: () => AsyncIterable<LlmChunk>,
    ) => AsyncIterable<LlmChunk>,
  ): void;
  effect?: (execute: () => void | (() => void)) => void;
  logger?: {
    debug?: (message: string) => void;
  };
}

/**
 * Capture OpenRouter `usage.cost` from completion responses and copy it onto
 * the `llm/stream` usage chunk before dsh writes the session row.
 */
export function apply(ctx: PluginContext, rawConfig?: unknown): void {
  const config = Config(
    rawConfig && typeof rawConfig === "object" ? rawConfig : {},
  ) as Config;
  const store = new CaptureStore({
    ttlMs: config.captureTtlMs,
    maxEntries: config.maxCaptures,
  });
  const release = installFetchCapture({
    store,
    extraHosts: () =>
      mergeExtraHosts(
        config.allowedHosts,
        config.extraHosts,
        process.env[ALLOWED_HOSTS_ENV],
      ),
    onError: (message) => {
      ctx.logger?.debug?.(message);
    },
  });
  ctx.on("llm/stream", (options, next) =>
    annotateUsageCost(options, next, {
      store,
      timeoutMs: config.awaitTimeoutMs,
    }),
  );
  // Cordis runs the effect immediately and calls the returned function on dispose.
  ctx.effect?.(() => () => {
    release();
    store.dispose();
  });
}
