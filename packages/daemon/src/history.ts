import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { Reading } from "@sector-001/core";

export interface HistoryOptions {
  /** File path, or ":memory:". Parent directories are created. */
  path: string;
  /** Samples older than this are deleted by prune(). 0 keeps everything. */
  retentionDays: number;
  /** Per-series write throttle: a sample closer than this to the last stored one is dropped. */
  minIntervalMs: number;
}
export interface HistoryQuery { source: string; metric: string; since: number; until?: number; limit?: number }
export interface HistoryResult { source: string; metric: string; points: Array<[number, number]>; bucketMs: number; truncated: boolean }

const DAY = 86_400_000;

/**
 * Narrow time-series store: `series(id, source, metric)` + `samples(series_id, at, value)`.
 * Raw samples keyed (series_id, at) so a later rollup table (avg/min/max per bucket) can be filled by one
 * GROUP BY over `samples` without a migration of existing rows. Only numeric/boolean readings are kept.
 */
export class HistoryStore {
  static readonly MAX_POINTS = 2000;
  static readonly DEFAULT_POINTS = 500;
  private readonly db: DatabaseSync;
  private readonly last = new Map<string, number>();
  private readonly ids = new Map<string, number>();
  private readonly stmts: { ins: StatementSync; upSeries: StatementSync; getSeries: StatementSync };
  private closed = false;

  constructor(private readonly o: HistoryOptions) {
    if (o.path !== ":memory:") mkdirSync(dirname(o.path), { recursive: true });
    this.db = new DatabaseSync(o.path);
    if (o.path !== ":memory:") this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS series (id INTEGER PRIMARY KEY, source TEXT NOT NULL, metric TEXT NOT NULL, UNIQUE (source, metric));
      CREATE TABLE IF NOT EXISTS samples (series_id INTEGER NOT NULL REFERENCES series(id), at INTEGER NOT NULL, value REAL NOT NULL, PRIMARY KEY (series_id, at)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS samples_at ON samples (at);
      PRAGMA user_version = 1;`);
    this.stmts = {
      ins: this.db.prepare("INSERT OR REPLACE INTO samples (series_id, at, value) VALUES (?, ?, ?)"),
      upSeries: this.db.prepare("INSERT OR IGNORE INTO series (source, metric) VALUES (?, ?)"),
      getSeries: this.db.prepare("SELECT id FROM series WHERE source = ? AND metric = ?"),
    };
  }

  private seriesId(source: string, metric: string, create: boolean): number | undefined {
    const k = `${source}\u0000${metric}`;
    let id = this.ids.get(k);
    if (id !== undefined) return id;
    if (create) this.stmts.upSeries.run(source, metric);
    const row = this.stmts.getSeries.get(source, metric) as { id: number } | undefined;
    if (row) { id = row.id; this.ids.set(k, id); }
    return id;
  }

  /** Best-effort: history must never break live ingest, so failures are swallowed. */
  record(r: Reading): void {
    if (this.closed) return;
    const v = typeof r.value === "number" ? r.value : typeof r.value === "boolean" ? (r.value ? 1 : 0) : undefined;
    if (v === undefined || !Number.isFinite(v)) return;
    const k = `${r.source}\u0000${r.metric}`;
    const prev = this.last.get(k);
    if (prev !== undefined && r.at - prev < this.o.minIntervalMs && r.at >= prev) return;
    try {
      const id = this.seriesId(r.source, r.metric, true)!;
      this.stmts.ins.run(id, r.at, v);
      this.last.set(k, r.at);
    } catch (e) { console.error(`[history] write failed: ${(e as Error).message}`); }
  }

  query(q: HistoryQuery): HistoryResult {
    const limit = Math.max(1, Math.min(HistoryStore.MAX_POINTS, Math.floor(q.limit ?? HistoryStore.DEFAULT_POINTS)));
    const out: HistoryResult = { source: q.source, metric: q.metric, points: [], bucketMs: 0, truncated: false };
    const id = this.seriesId(q.source, q.metric, false);
    if (id === undefined) return out;
    const until = q.until ?? Number.MAX_SAFE_INTEGER;
    const agg = this.db.prepare("SELECT COUNT(*) AS n, MIN(at) AS lo, MAX(at) AS hi FROM samples WHERE series_id = ? AND at >= ? AND at <= ?").get(id, q.since, until) as { n: number; lo: number | null; hi: number | null };
    if (!agg.n) return out;
    if (agg.n <= limit) {
      const rows = this.db.prepare("SELECT at, value FROM samples WHERE series_id = ? AND at >= ? AND at <= ? ORDER BY at").all(id, q.since, until) as Array<{ at: number; value: number }>;
      out.points = rows.map((x) => [x.at, x.value]);
      return out;
    }
    // Downsample: equal-width buckets anchored at the first sample, averaged. At most `limit` buckets.
    const bucketMs = Math.ceil((agg.hi! - agg.lo! + 1) / limit);
    const rows = this.db.prepare("SELECT CAST((at - ?1) / ?2 AS INTEGER) AS b, AVG(value) AS v FROM samples WHERE series_id = ?3 AND at >= ?4 AND at <= ?5 GROUP BY b ORDER BY b")
      .all(agg.lo!, bucketMs, id, q.since, until) as Array<{ b: number; v: number }>;
    out.points = rows.map((x) => [agg.lo! + Math.trunc(x.b) * bucketMs, x.v]);
    out.bucketMs = bucketMs; out.truncated = true;
    return out;
  }

  /** Delete samples older than retention (and series left with none). Returns samples deleted. */
  prune(now = Date.now()): number {
    if (this.closed || this.o.retentionDays <= 0) return 0;
    const cutoff = now - this.o.retentionDays * DAY;
    const res = this.db.prepare("DELETE FROM samples WHERE at < ?").run(cutoff);
    const gone = this.db.prepare("SELECT id, source, metric FROM series WHERE id NOT IN (SELECT DISTINCT series_id FROM samples)").all() as Array<{ id: number; source: string; metric: string }>;
    for (const s of gone) { this.db.prepare("DELETE FROM series WHERE id = ?").run(s.id); this.ids.delete(`${s.source}\u0000${s.metric}`); this.last.delete(`${s.source}\u0000${s.metric}`); }
    return Number(res.changes);
  }

  seriesCount(): number { return Number((this.db.prepare("SELECT COUNT(*) AS n FROM series").get() as { n: number }).n); }

  close(): void { if (!this.closed) { this.closed = true; this.db.close(); } }
}
