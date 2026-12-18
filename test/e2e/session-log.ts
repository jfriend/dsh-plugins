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
  /** Zstd frames decoded from this file (`1` for plain jsonl). */
  frames: number;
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

export interface DecodedSessionLog {
  rows: SessionLogRow[];
  /** Number of zstd frames in the file, or `1` for a plain jsonl log. */
  frames: number;
}

export function decodeSessionLog(path: string): SessionLogRow[] {
  return decodeSessionLogDetail(path).rows;
}

/** Decode a session log and report how many zstd frames were concatenated. */
export function decodeSessionLogDetail(path: string): DecodedSessionLog {
  const buf = readFileSync(path);
  if (!path.endsWith(".zstd")) {
    return { rows: parseRows(buf.toString("utf8")), frames: 1 };
  }
  const { text, frames } = decompressConcatenatedZstd(buf);
  return { rows: parseRows(text), frames };
}

function parseRows(text: string): SessionLogRow[] {
  return text
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as SessionLogRow);
}

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/**
 * dsh appends each batch as its own zstd frame. `zstdDecompressSync` returns
 * only the first frame and accepts a short buffer, so split frames by the
 * zstd frame header and then decompress each one.
 */
function decompressConcatenatedZstd(buf: Buffer): {
  text: string;
  frames: number;
} {
  const parts: Buffer[] = [];
  let offset = 0;
  let frames = 0;
  while (offset < buf.length) {
    const length = zstdFrameLength(buf, offset);
    if (length < 0)
      throw new Error(`invalid zstd frame at offset ${offset} in session log`);
    parts.push(zstdDecompressSync(buf.subarray(offset, offset + length)));
    offset += length;
    frames += 1;
  }
  if (frames < 1) throw new Error("session log contained no zstd frames");
  return { text: Buffer.concat(parts).toString("utf8"), frames };
}

/** Byte length of the zstd frame that starts at `offset`, or `-1`. */
function zstdFrameLength(buf: Buffer, offset: number): number {
  if (
    offset + 4 > buf.length ||
    !buf.subarray(offset, offset + 4).equals(ZSTD_MAGIC)
  )
    return -1;
  let cursor = offset + 4;
  if (cursor >= buf.length) return -1;
  const descriptor = buf[cursor]!;
  cursor += 1;
  if ((descriptor & 0x08) !== 0) return -1;
  const contentSizeFlag = (descriptor >> 6) & 0x03;
  const singleSegment = (descriptor & 0x20) !== 0;
  const dictionaryFlag = descriptor & 0x03;
  const checksum = (descriptor & 0x04) !== 0;
  if (!singleSegment) {
    if (cursor >= buf.length) return -1;
    cursor += 1;
  }
  cursor += [0, 1, 2, 4][dictionaryFlag]!;
  const contentSizeBytes =
    contentSizeFlag === 0
      ? singleSegment
        ? 1
        : 0
      : contentSizeFlag === 1
        ? 2
        : contentSizeFlag === 2
          ? 4
          : 8;
  cursor += contentSizeBytes;
  if (cursor > buf.length) return -1;
  while (cursor + 3 <= buf.length) {
    const header =
      buf[cursor]! | (buf[cursor + 1]! << 8) | (buf[cursor + 2]! << 16);
    const last = (header & 1) !== 0;
    const type = (header >> 1) & 0x03;
    const size = header >> 3;
    cursor += 3;
    if (type === 0) cursor += size;
    else if (type === 1) cursor += 1;
    else if (type === 2) cursor += size;
    else return -1;
    if (cursor > buf.length) return -1;
    if (last) {
      if (checksum) cursor += 4;
      if (cursor > buf.length) return -1;
      return cursor - offset;
    }
  }
  return -1;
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
      const { rows, frames } = decodeSessionLogDetail(path);
      const header = rows[0] as (SessionLogRow & { id?: string }) | undefined;
      return { path, sessionId: header?.id ?? path, rows, frames };
    });
}

/** Rows that carry model usage: `assistant/message` and `assistant/attempt`. */
export function usageRows(rows: SessionLogRow[]): SessionLogRow[] {
  return rows.filter(
    (r) => r.type === "assistant/message" || r.type === "assistant/attempt",
  );
}
