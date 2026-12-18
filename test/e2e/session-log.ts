/**
 * Locates and decodes dsh session logs (`session.v4.jsonl.zstd` or
 * `session.v4.jsonl`) under `$DSH_HOME/sessions`.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";

export interface SessionLogRow {
  type: string;
  seq?: number;
  time?: number;
  data?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface SessionLog {
  path: string;
  sessionId: string;
  rows: SessionLogRow[];
}

function walk(dir: string, out: string[]): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const e of entries) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/^session\.v\d+\.jsonl(\.zstd)?$/.test(e)) out.push(p);
  }
}

export function decodeSessionLog(path: string): SessionLogRow[] {
  const buf = readFileSync(path);
  const text = path.endsWith(".zstd")
    ? zstdDecompressSync(buf).toString("utf8")
    : buf.toString("utf8");
  return text
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as SessionLogRow);
}

/** Find every session log under `dshHome`, optionally filtered by session id. */
export function findSessionLogs(
  dshHome: string,
  sessionId?: string,
): SessionLog[] {
  const files: string[] = [];
  walk(join(dshHome, "sessions"), files);
  return files
    .filter((p) => !sessionId || p.includes(sessionId))
    .map((path) => {
      const rows = decodeSessionLog(path);
      const header = rows[0] as (SessionLogRow & { id?: string }) | undefined;
      return { path, sessionId: header?.id ?? path, rows };
    });
}

/** Rows that carry model usage: `assistant/message` and `assistant/attempt`. */
export function usageRows(rows: SessionLogRow[]): SessionLogRow[] {
  return rows.filter(
    (r) => r.type === "assistant/message" || r.type === "assistant/attempt",
  );
}
