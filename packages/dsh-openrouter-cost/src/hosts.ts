/** Environment variable listing extra allowed hosts, separated by commas or whitespace. */
export const ALLOWED_HOSTS_ENV = "DSH_OPENROUTER_COST_ALLOWED_HOSTS";

/** Built-in host and any subdomain of it (`api.openrouter.ai`). */
const DEFAULT_HOST = "openrouter.ai";

/**
 * Merge plugin config and the environment allowlist.
 * `allowedHosts` and `extraHosts` are both additive; neither replaces
 * `openrouter.ai`.
 */
export function mergeExtraHosts(
  allowedHosts: readonly string[] | undefined,
  extraHosts: readonly string[] | undefined,
  envValue: string | undefined,
): string[] {
  const fromEnv = (envValue ?? "").split(/[\s,]+/).filter(Boolean);
  return [...(allowedHosts ?? []), ...(extraHosts ?? []), ...fromEnv];
}

/** Hostname (no port) from a config entry, which may be a host, host:port, or URL. */
export function normalizeHost(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return "";
  if (trimmed.includes("://")) {
    try {
      return new URL(trimmed).hostname.replace(/^\[|\]$/g, "");
    } catch {
      return "";
    }
  }
  const hostport = trimmed.split("/")[0] ?? "";
  if (hostport.startsWith("[")) {
    const end = hostport.indexOf("]");
    return end >= 0 ? hostport.slice(1, end) : hostport;
  }
  return hostport.replace(/:\d+$/, "");
}

/** Whether a response hostname may be captured. */
export function hostAllowed(
  hostname: string,
  extras: readonly string[],
): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === DEFAULT_HOST || host.endsWith(`.${DEFAULT_HOST}`)) return true;
  for (const raw of extras) {
    const entry = normalizeHost(raw);
    if (!entry) continue;
    if (entry.startsWith("*.")) {
      const suffix = entry.slice(1);
      if (host.endsWith(suffix) && host.length > suffix.length) return true;
      continue;
    }
    if (host === entry || host.endsWith(`.${entry}`)) return true;
  }
  return false;
}

const COMPLETION_PATH = /\/(?:chat\/completions|responses)(?:\/|$)/;

/** Chat-completions (or responses) URL on an allowed host, otherwise `undefined`. */
export function capturableUrl(
  raw: string,
  extras: readonly string[],
): URL | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (!COMPLETION_PATH.test(url.pathname)) return undefined;
  if (!hostAllowed(url.hostname, extras)) return undefined;
  return url;
}
