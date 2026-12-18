import { recordableCost } from "./cost.js";

/** Result of matching a stream to a captured completion. */
export interface LookupResult {
  /** A capture was found and consumed. `cost` may still be absent (`is_byok`). */
  matched: boolean;
  /** Exact cost to attach, when the cost rule accepts it. */
  cost?: number;
}

export interface LookupQuery {
  responseId?: string;
  sessionId?: string;
  /** Bound on waiting for an in-flight body parse. `0` does not wait. */
  timeoutMs: number;
  /**
   * Skip the response id and use the newest unconsumed capture for
   * `sessionId`. Used when a stream ends without `finish` or the attempt errors.
   */
  fallbackOnly?: boolean;
}

interface CaptureRecord {
  responseId?: string;
  sessionId?: string;
  cost?: number;
  seq: number;
  at: number;
  alive: boolean;
  settled: boolean;
  done: Promise<void>;
  resolve: () => void;
}

/** Fills in one in-flight response as its body is parsed. */
export interface CaptureWriter {
  noteId(id: string): void;
  noteUsage(usage: unknown): void;
  finish(): void;
}

export interface CaptureStoreOptions {
  /** Drop captures older than this many milliseconds. Default 5 minutes. */
  ttlMs?: number;
  /** Maximum live captures. Default 256. */
  maxEntries?: number;
  now?: () => number;
}

const DEFAULT_TTL_MS = 5 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 256;

/**
 * In-memory captures keyed by provider response id.
 * Entries are removed when consumed, when they expire, or when the map
 * exceeds `maxEntries`, so a long-running process does not retain them.
 */
export class CaptureStore {
  private readonly byId = new Map<string, CaptureRecord>();
  private readonly bySession = new Map<string, Set<CaptureRecord>>();
  private readonly unscoped = new Set<CaptureRecord>();
  private readonly inflight = new Set<Promise<void>>();
  private seq = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: CaptureStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.now = options.now ?? Date.now;
    const period = Math.max(1000, Math.min(this.ttlMs || 1000, 60_000));
    this.timer = setInterval(() => this.evict(), period);
    (this.timer as unknown as { unref?: () => void }).unref?.();
  }

  /** Live captures, including those whose response id is not known yet. */
  get size(): number {
    return this.allRecords().length;
  }

  /** Start a capture before the response id has been parsed. */
  open(sessionId?: string): CaptureWriter {
    this.evict();
    let resolve!: () => void;
    const done = new Promise<void>((settle) => {
      resolve = settle;
    });
    const record: CaptureRecord = {
      sessionId,
      seq: ++this.seq,
      at: this.now(),
      alive: true,
      settled: false,
      done,
      resolve,
    };
    this.inflight.add(done);
    this.track(record);
    this.enforceMax();
    return {
      noteId: (id: string) => this.noteId(record, id),
      noteUsage: (usage: unknown) => this.noteUsage(record, usage),
      finish: () => this.finish(record),
    };
  }

  /**
   * Resolve the cost for a stream.
   * A known response id waits only on that capture. A miss does not borrow
   * another capture. With `fallbackOnly`, the newest unconsumed capture for
   * the session is used.
   */
  async lookup(query: LookupQuery): Promise<LookupResult> {
    this.evict();
    if (!query.fallbackOnly && query.responseId) {
      const record = await this.waitForId(
        query.responseId,
        query.sessionId,
        query.timeoutMs,
      );
      if (record) return this.consume(record);
      return { matched: false };
    }
    if (query.sessionId) {
      const record = await this.waitForNewest(query.sessionId, query.timeoutMs);
      if (record) return this.consume(record);
    }
    return { matched: false };
  }

  /** Resolves when every capture that was in flight at the call has settled. */
  whenIdle(): Promise<void> {
    return Promise.all([...this.inflight]).then(() => undefined);
  }

  /** Drop expired captures. Also invoked from {@link open} and {@link lookup}. */
  evict(now = this.now()): void {
    for (const record of this.allRecords()) {
      if (now - record.at >= this.ttlMs) this.discard(record);
    }
  }

  /** Drop every capture and stop the eviction timer. */
  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const record of this.allRecords()) this.discard(record);
  }

  private noteId(record: CaptureRecord, id: string): void {
    if (!record.alive || !id || record.responseId === id) return;
    if (record.responseId && this.byId.get(record.responseId) === record)
      this.byId.delete(record.responseId);
    record.responseId = id;
    const previous = this.byId.get(id);
    if (previous && previous !== record) this.discard(previous);
    this.byId.set(id, record);
  }

  private noteUsage(record: CaptureRecord, usage: unknown): void {
    if (!record.alive) return;
    record.cost = recordableCost(usage);
  }

  private finish(record: CaptureRecord): void {
    this.settle(record);
    if (record.alive) {
      this.evict();
      this.enforceMax();
    }
  }

  private async waitForId(
    id: string,
    sessionId: string | undefined,
    timeoutMs: number,
  ): Promise<CaptureRecord | undefined> {
    const existing = this.byId.get(id);
    if (existing && !existing.settled)
      await raceTimeout(existing.done, timeoutMs);
    else if (!existing) await raceTimeout(this.pending(sessionId), timeoutMs);
    const record = this.byId.get(id);
    return record?.alive ? record : undefined;
  }

  private async waitForNewest(
    sessionId: string,
    timeoutMs: number,
  ): Promise<CaptureRecord | undefined> {
    await raceTimeout(this.pending(sessionId), timeoutMs);
    const candidates = [...(this.bySession.get(sessionId) ?? [])].filter(
      (record) => record.alive,
    );
    candidates.sort((a, b) => b.seq - a.seq);
    const settled = candidates.filter((record) => record.settled);
    return (settled.length > 0 ? settled : candidates)[0];
  }

  /** In-flight parses that might belong to this session. */
  private pending(sessionId: string | undefined): Promise<void> {
    const pending: Promise<void>[] = [];
    const consider = (record: CaptureRecord) => {
      if (!record.settled) pending.push(record.done);
    };
    if (sessionId) {
      for (const record of this.bySession.get(sessionId) ?? [])
        consider(record);
    } else {
      for (const record of this.allRecords()) consider(record);
    }
    for (const record of this.unscoped) consider(record);
    return Promise.all(pending).then(() => undefined);
  }

  private consume(record: CaptureRecord): LookupResult {
    const result: LookupResult = { matched: true, cost: record.cost };
    this.discard(record);
    return result;
  }

  private track(record: CaptureRecord): void {
    if (record.sessionId) {
      let group = this.bySession.get(record.sessionId);
      if (!group) this.bySession.set(record.sessionId, (group = new Set()));
      group.add(record);
    } else {
      this.unscoped.add(record);
    }
  }

  private discard(record: CaptureRecord): void {
    if (record.responseId && this.byId.get(record.responseId) === record)
      this.byId.delete(record.responseId);
    if (record.sessionId) {
      const group = this.bySession.get(record.sessionId);
      group?.delete(record);
      if (group && group.size === 0) this.bySession.delete(record.sessionId);
    } else {
      this.unscoped.delete(record);
    }
    record.alive = false;
    this.settle(record);
  }

  private settle(record: CaptureRecord): void {
    if (record.settled) return;
    record.settled = true;
    this.inflight.delete(record.done);
    record.resolve();
  }

  private enforceMax(): void {
    let guard = 0;
    while (this.size > this.maxEntries && guard++ < this.size + 1) {
      const records = this.allRecords().sort(
        (a, b) => a.at - b.at || a.seq - b.seq,
      );
      const victim = records.find((record) => record.settled) ?? records[0];
      if (!victim) break;
      this.discard(victim);
    }
  }

  private allRecords(): CaptureRecord[] {
    const seen = new Set<CaptureRecord>();
    for (const record of this.byId.values()) seen.add(record);
    for (const group of this.bySession.values()) {
      for (const record of group) seen.add(record);
    }
    for (const record of this.unscoped) seen.add(record);
    return [...seen].filter((record) => record.alive);
  }
}

function raceTimeout(promise: Promise<void>, ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    promise.then(done, done);
  });
}
