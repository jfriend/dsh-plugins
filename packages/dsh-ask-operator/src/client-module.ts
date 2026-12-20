/**
 * Resolve and load the `@modelcontextprotocol/client` instance that dsh uses.
 *
 * A static import from this package walks the plugin directory first, so a
 * local copy under the plugin's `node_modules` becomes a second `Client`
 * class. Patching that class leaves dsh's 60s MCP timeout unchanged.
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire, findPackageJSON } from "node:module";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Bare specifier shared with dsh's MCP client bridge. */
export const CLIENT_SPECIFIER = "@modelcontextprotocol/client";

const DSH_PACKAGE_NAME = "@deepseek-ai/dsh";
const DSH_MCP_CLIENT_PACKAGE = "@deepseek-ai/dsh-mcp-client";

export type ClientModuleSource = "dsh-mcp-client" | "dsh" | "fallback";

export interface ResolvedClientModule {
  /** `file:` URL of the ESM entry this process should import. */
  moduleUrl: string;
  /** How the URL was chosen. */
  source: ClientModuleSource;
  /** Absolute dsh package root when this process is running under dsh. */
  dshRoot?: string;
  /** True when `moduleUrl` is the copy resolved from the dsh module tree. */
  insideDshTree: boolean;
}

export interface LoadedClientModule extends ResolvedClientModule {
  Client: { prototype: object };
}

interface ClientPackageJson {
  exports?: {
    "."?:
      | string
      | {
          import?: string | { default?: string };
          default?: string;
        };
  };
  module?: string;
  main?: string;
}

let loaded: Promise<LoadedClientModule> | undefined;

function realpathOr(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return target;
  }
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8")) as unknown;
}

function packageName(dir: string): string | undefined {
  try {
    const parsed = readJson(join(dir, "package.json")) as { name?: unknown };
    return typeof parsed.name === "string" ? parsed.name : undefined;
  } catch {
    return undefined;
  }
}

function* walkParents(start: string): Generator<string> {
  let current = resolve(start);
  try {
    current = realpathSync(current);
  } catch {
    // Keep the resolved path when the start point is missing.
  }
  for (;;) {
    yield current;
    const parent = dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

function directoryOf(target: string): string {
  const resolved = realpathOr(resolve(target));
  if (
    resolved.endsWith(".js") ||
    resolved.endsWith(".mjs") ||
    resolved.endsWith(".cjs")
  ) {
    return dirname(resolved);
  }
  return resolved;
}

/** Locate the installed `@deepseek-ai/dsh` package from this process. */
export function findDshPackageRoot(
  argv1: string | undefined = process.argv[1],
  execPath: string = process.execPath,
): string | undefined {
  const starts = [argv1, execPath].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
  for (const start of starts) {
    for (const dir of walkParents(directoryOf(start))) {
      if (packageName(dir) === DSH_PACKAGE_NAME) return dir;
    }
  }
  return undefined;
}

function esmEntryFromPackageJson(packageJsonPath: string): string | undefined {
  let parsed: ClientPackageJson;
  try {
    parsed = readJson(packageJsonPath) as ClientPackageJson;
  } catch {
    return undefined;
  }
  const exported = parsed.exports?.["."];
  let relativeEntry: string | undefined;
  if (typeof exported === "string") {
    relativeEntry = exported;
  } else if (exported && typeof exported === "object") {
    if (typeof exported.import === "string") relativeEntry = exported.import;
    else if (
      exported.import &&
      typeof exported.import === "object" &&
      typeof exported.import.default === "string"
    ) {
      relativeEntry = exported.import.default;
    } else if (typeof exported.default === "string") {
      relativeEntry = exported.default;
    }
  }
  relativeEntry ??= parsed.module ?? parsed.main;
  if (!relativeEntry) return undefined;
  const absolute = join(dirname(packageJsonPath), relativeEntry);
  if (!existsSync(absolute)) return undefined;
  return pathToFileURL(realpathOr(absolute)).href;
}

function findClientPackageJson(fromFile: string): string | undefined {
  try {
    const found = findPackageJSON(CLIENT_SPECIFIER, pathToFileURL(fromFile));
    if (typeof found === "string" && existsSync(found)) return found;
  } catch {
    // Fall through to createRequire, then give up on this anchor.
  }
  try {
    const require = createRequire(fromFile);
    const resolved = require.resolve(CLIENT_SPECIFIER);
    for (const dir of walkParents(dirname(resolved))) {
      const candidate = join(dir, "package.json");
      if (!existsSync(candidate)) continue;
      try {
        const parsed = readJson(candidate) as { name?: unknown };
        if (parsed.name === CLIENT_SPECIFIER) return candidate;
      } catch {
        // Keep walking until the package root is found.
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function resolveClientFrom(fromFile: string): string | undefined {
  const packageJson = findClientPackageJson(fromFile);
  return packageJson ? esmEntryFromPackageJson(packageJson) : undefined;
}

function isInside(childUrl: string, root: string): boolean {
  let child: string;
  try {
    child = realpathOr(fileURLToPath(childUrl));
  } catch {
    return false;
  }
  const parent = realpathOr(root);
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function fallbackModuleUrl(): string {
  try {
    return import.meta.resolve(CLIENT_SPECIFIER);
  } catch {
    return CLIENT_SPECIFIER;
  }
}

/**
 * Choose the `@modelcontextprotocol/client` ESM URL.
 * Under dsh, resolve from `dsh-mcp-client` and the dsh package before any
 * fallback that could pick up a copy sitting next to this plugin.
 */
export function resolveHostClientModule(): ResolvedClientModule {
  const dshRoot = findDshPackageRoot();
  if (dshRoot) {
    const mcpClientPkg = join(
      dshRoot,
      "node_modules",
      DSH_MCP_CLIENT_PACKAGE,
      "package.json",
    );
    if (existsSync(mcpClientPkg)) {
      const fromMcp = resolveClientFrom(mcpClientPkg);
      if (fromMcp) {
        return {
          moduleUrl: fromMcp,
          source: "dsh-mcp-client",
          dshRoot,
          insideDshTree:
            isInside(fromMcp, dshRoot) ||
            isInside(fromMcp, join(dshRoot, "node_modules")),
        };
      }
    }
    const fromDsh = resolveClientFrom(join(dshRoot, "package.json"));
    if (fromDsh) {
      return {
        moduleUrl: fromDsh,
        source: "dsh",
        dshRoot,
        insideDshTree:
          isInside(fromDsh, dshRoot) ||
          isInside(fromDsh, join(dshRoot, "node_modules")),
      };
    }
  }

  const moduleUrl = fallbackModuleUrl();
  return {
    moduleUrl,
    source: "fallback",
    dshRoot,
    insideDshTree: dshRoot
      ? isInside(moduleUrl, dshRoot) ||
        isInside(moduleUrl, join(dshRoot, "node_modules"))
      : false,
  };
}

async function importClient(moduleUrl: string): Promise<{ prototype: object }> {
  const loadedModule = (await import(moduleUrl)) as {
    Client?: { prototype: object };
  };
  if (!loadedModule.Client || typeof loadedModule.Client !== "function") {
    throw new Error(
      `${CLIENT_SPECIFIER} at ${moduleUrl} does not export Client`,
    );
  }
  return loadedModule.Client;
}

/** Load the host MCP `Client` class, caching the first successful import. */
export function loadClientModule(): Promise<LoadedClientModule> {
  loaded ??= (async () => {
    const resolved = resolveHostClientModule();
    const Client = await importClient(resolved.moduleUrl);
    return { ...resolved, Client };
  })();
  return loaded;
}

/** Test-only: drop the cached host module so a later load can resolve again. */
export function resetClientModuleCache(): void {
  loaded = undefined;
}
