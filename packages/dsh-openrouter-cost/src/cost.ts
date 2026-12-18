/**
 * OpenRouter `usage` objects as they appear on a chat completion.
 * Only `cost` and `is_byok` are consulted; everything else is ignored.
 */
export interface ProviderUsage {
  cost?: unknown;
  is_byok?: unknown;
}

/**
 * Cost to copy into the session log, or `undefined` when nothing should be
 * recorded.
 *
 * Record OpenRouter's exact `usage.cost` whenever `is_byok !== true`
 * (including when `is_byok` is omitted) and `cost` is a finite number >= 0.
 * `is_byok === true`, a missing usage object, or a missing, negative, NaN,
 * infinite, or non-numeric cost records nothing.
 */
export function recordableCost(usage: unknown): number | undefined {
  if (!usage || typeof usage !== "object" || Array.isArray(usage))
    return undefined;
  const record = usage as ProviderUsage;
  if (record.is_byok === true) return undefined;
  const cost = record.cost;
  if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0)
    return undefined;
  return cost;
}
