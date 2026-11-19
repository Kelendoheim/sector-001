import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HistoryStore } from "../src/history.js";
import { RulesEngine } from "../src/rules.js";
import { Hub, buildServer } from "../src/server.js";
import { parseConfig } from "../src/config.js";

const DAY = 86_400_000;
const r = (metric: string, value: number | string | boolean, at: number, source = "s") => ({ source, metric, value, at });
let closers: Array<() => unknown> = [];
afterEach(async () => { for (const c of closers) await c(); closers = []; });
const mem = (o: Partial<ConstructorParameters<typeof HistoryStore>[0]> = {}) => { const h = new HistoryStore({ path: ":memory:", retentionDays: 30, minIntervalMs: 0, ...o }); closers.push(() => h.close()); return h; };

describe("HistoryStore", () => {
  it("stores numeric and boolean readings, skips strings, returns ascending points", () => {
    const h = mem();
    h.record(r("m", 2, 2000)); h.record(r("m", 1, 1000)); h.record(r("m", true, 3000)); h.record(r("m", "up", 4000));
    expect(h.query({ source: "s", metric: "m", since: 0 })).toEqual({ source: "s", metric: "m", points: [[1000, 1], [2000, 2], [3000, 1]], bucketMs: 0, truncated: false });
  });
  it("filters by source, metric and since/until", () => {
    const h = mem();
    h.record(r("m", 1, 100)); h.record(r("m", 2, 200)); h.record(r("m", 9, 200, "other")); h.record(r("n", 7, 200));
    expect(h.query({ source: "s", metric: "m", since: 150 }).points).toEqual([[200, 2]]);
    expect(h.query({ source: "s", metric: "m", since: 0, until: 150 }).points).toEqual([[100, 1]]);
    expect(h.query({ source: "nope", metric: "m", since: 0 }).points).toEqual([]);
  });
  it("throttles per series with minIntervalMs", () => {
    const h = mem({ minIntervalMs: 1000 });
    for (const at of [0, 400, 999, 1000, 1500, 2100]) h.record(r("m", at, at));
    h.record(r("x", 5, 100));
    expect(h.query({ source: "s", metric: "m", since: 0 }).points.map((p) => p[0])).toEqual([0, 1000, 2100]);
    expect(h.query({ source: "s", metric: "x", since: 0 }).points).toHaveLength(1);
  });
  it("bounds results by averaging into buckets when there are more points than the limit", () => {
    const h = mem();
    for (let i = 0; i < 1000; i++) h.record(r("m", i, i * 1000));
    const q = h.query({ source: "s", metric: "m", since: 0, limit: 100 });
    expect(q.points.length).toBeLessThanOrEqual(100);
    expect(q.bucketMs).toBeGreaterThan(0);
    const avg = q.points.reduce((a, p) => a + p[1], 0) / q.points.length;
    expect(avg).toBeGreaterThan(400); expect(avg).toBeLessThan(600);
    for (let i = 1; i < q.points.length; i++) expect(q.points[i]![0]).toBeGreaterThan(q.points[i - 1]![0]);
  });
  it("clamps limit to a hard maximum", () => {
    const h = mem();
    for (let i = 0; i < 2500; i++) h.record(r("m", i, i));
    expect(h.query({ source: "s", metric: "m", since: 0, limit: 999999 }).points.length).toBeLessThanOrEqual(HistoryStore.MAX_POINTS);
  });
  it("prunes samples older than retention and orphan series, returning the deleted count", () => {
    const h = mem({ retentionDays: 7 });
    const now = 100 * DAY;
    h.record(r("old", 1, now - 8 * DAY)); h.record(r("new", 1, now - 1 * DAY)); h.record(r("mixed", 1, now - 9 * DAY)); h.record(r("mixed", 2, now - DAY));
    expect(h.prune(now)).toBe(2);
    expect(h.query({ source: "s", metric: "old", since: 0 }).points).toEqual([]);
    expect(h.query({ source: "s", metric: "mixed", since: 0 }).points).toEqual([[now - DAY, 2]]);
    expect(h.seriesCount()).toBe(2);
  });
  it("retentionDays 0 disables pruning", () => {
    const h = mem({ retentionDays: 0 });
    h.record(r("m", 1, 1)); expect(h.prune(1e15)).toBe(0);
  });
  it("persists to a file and reopens", () => {
    const dir = mkdtempSync(join(tmpdir(), "hist-"));
    const path = join(dir, "sub", "h.sqlite");
    const a = new HistoryStore({ path, retentionDays: 30, minIntervalMs: 0 }); a.record(r("m", 5, 10)); a.close();
    expect(existsSync(path)).toBe(true);
    const b = new HistoryStore({ path, retentionDays: 30, minIntervalMs: 0 });
    expect(b.query({ source: "s", metric: "m", since: 0 }).points).toEqual([[10, 5]]); b.close();
  });
  it("never throws from record on a closed store (history must not break ingest)", () => {
    const h = new HistoryStore({ path: ":memory:", retentionDays: 1, minIntervalMs: 0 }); h.close();
    expect(() => h.record(r("m", 1, 1))).not.toThrow();
  });
});

describe("Hub + history", () => {
  it("ingest records into the store", () => {
    const history = mem();
    const hub = new Hub({ mode: "demo", engine: new RulesEngine([]), history });
    hub.ingest(r("m", 3, 50));
    expect(history.query({ source: "s", metric: "m", since: 0 }).points).toEqual([[50, 3]]);
  });
});

describe("GET /api/history", () => {
  async function start(token?: string, withHistory = true) {
    const history = withHistory ? mem() : undefined;
    const hub = new Hub({ mode: token ? "live" : "demo", token, engine: new RulesEngine([]), history });
    const app = await buildServer(hub, token);
    closers.push(() => app.close());
    return { hub, app };
  }
  it("requires the token like other routes", async () => {
    const { app } = await start("t".repeat(20));
    expect((await app.inject({ url: "/api/history?source=s&metric=m" })).statusCode).toBe(401);
    expect((await app.inject({ url: "/api/history?source=s&metric=m", headers: { authorization: "Bearer " + "t".repeat(20) } })).statusCode).toBe(200);
  });
  it("returns points for source/metric/since", async () => {
    const { app, hub } = await start();
    hub.ingest(r("m", 1, 1000)); hub.ingest(r("m", 2, 2000));
    const res = await app.inject({ url: "/api/history?source=s&metric=m&since=1500" });
    expect(res.json()).toMatchObject({ source: "s", metric: "m", points: [[2000, 2]] });
  });
  it("accepts ISO since and defaults to the last 24h", async () => {
    const { app, hub } = await start();
    const now = Date.now();
    hub.ingest(r("m", 1, now - 2 * DAY)); hub.ingest(r("m", 2, now - 1000));
    expect((await app.inject({ url: "/api/history?source=s&metric=m" })).json().points).toHaveLength(1);
    const iso = new Date(now - 3 * DAY).toISOString();
    expect((await app.inject({ url: `/api/history?source=s&metric=m&since=${encodeURIComponent(iso)}` })).json().points).toHaveLength(2);
  });
  it("400s on missing or bad params; honours limit but never exceeds the cap", async () => {
    const { app, hub } = await start();
    for (const u of ["/api/history", "/api/history?source=s", "/api/history?source=s&metric=m&since=abc", "/api/history?source=s&metric=m&limit=-1", `/api/history?source=${"x".repeat(300)}&metric=m`])
      expect((await app.inject({ url: u })).statusCode, u).toBe(400);
    for (let i = 0; i < 50; i++) hub.ingest(r("m", i, Date.now() - 50 + i));
    expect((await app.inject({ url: "/api/history?source=s&metric=m&limit=10" })).json().points.length).toBeLessThanOrEqual(10);
    expect((await app.inject({ url: "/api/history?source=s&metric=m&limit=99999999" })).statusCode).toBe(200);
  });
  it("503s when history is disabled", async () => {
    const { app } = await start(undefined, false);
    expect((await app.inject({ url: "/api/history?source=s&metric=m" })).statusCode).toBe(503);
  });
});

describe("GET /api/history/batch", () => {
  async function start(token?: string, withHistory = true) {
    const history = withHistory ? mem() : undefined;
    const hub = new Hub({ mode: token ? "live" : "demo", token, engine: new RulesEngine([]), history });
    const app = await buildServer(hub, token);
    closers.push(() => app.close());
    return { hub, app };
  }
  it("requires the token", async () => {
    const { app } = await start("t".repeat(20));
    expect((await app.inject({ url: "/api/history/batch?series=s|m" })).statusCode).toBe(401);
    expect((await app.inject({ url: "/api/history/batch?series=s|m", headers: { authorization: "Bearer " + "t".repeat(20) } })).statusCode).toBe(200);
  });
  it("returns each series keyed by source|metric, empty for unknown ones", async () => {
    const { app, hub } = await start();
    hub.ingest(r("m", 1, 1000)); hub.ingest(r("m", 2, 2000)); hub.ingest(r("n", 9, 2000));
    const res = await app.inject({ url: "/api/history/batch?series=s|m,s|n,s|missing&since=1500" });
    expect(res.statusCode).toBe(200);
    const j = res.json() as { series: Record<string, { points: number[][] }> };
    expect(j.series["s|m"]!.points).toEqual([[2000, 2]]);
    expect(j.series["s|n"]!.points).toEqual([[2000, 9]]);
    expect(j.series["s|missing"]!.points).toEqual([]);
  });
  it("caps the series count at 50 and validates params", async () => {
    const { app } = await start();
    const many = (n: number) => Array.from({ length: n }, (_, i) => `s|m${i}`).join(",");
    expect((await app.inject({ url: `/api/history/batch?series=${many(50)}` })).statusCode).toBe(200);
    expect((await app.inject({ url: `/api/history/batch?series=${many(51)}` })).statusCode).toBe(400);
    for (const u of ["/api/history/batch", "/api/history/batch?series=", "/api/history/batch?series=nobar", "/api/history/batch?series=s|m&since=abc", "/api/history/batch?series=s|m&limit=0", `/api/history/batch?series=${"x".repeat(300)}|m`])
      expect((await app.inject({ url: u })).statusCode, u).toBe(400);
  });
  it("applies the same per-series point cap and bucketing as /api/history", async () => {
    const { app, hub } = await start();
    for (let i = 0; i < 50; i++) hub.ingest(r("m", i, Date.now() - 50 + i));
    const j = (await app.inject({ url: "/api/history/batch?series=s|m&limit=10" })).json() as { series: Record<string, { points: unknown[]; truncated: boolean }> };
    expect(j.series["s|m"]!.points.length).toBeLessThanOrEqual(10);
    expect(j.series["s|m"]!.truncated).toBe(true);
    expect((await app.inject({ url: "/api/history/batch?series=s|m&limit=99999999" })).statusCode).toBe(200);
  });
  it("503s when history is disabled", async () => {
    const { app } = await start(undefined, false);
    expect((await app.inject({ url: "/api/history/batch?series=s|m" })).statusCode).toBe(503);
  });
});

describe("history config", () => {
  it("defaults and validation", () => {
    expect(parseConfig("", {}).history).toMatchObject({ enabled: true, retentionDays: 30 });
    expect(parseConfig("history: { retentionDays: 7, enabled: false }", {}).history).toMatchObject({ enabled: false, retentionDays: 7 });
    expect(() => parseConfig("history: { retentionDays: -1 }", {})).toThrow();
  });
});
