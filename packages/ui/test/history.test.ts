import { describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import type { Reading } from "@sector-001/core";
import { fetchHistory, fetchHistoryBatch, mergeHistory, useHistoryPrefill } from "../src/lib/history.js";
import { initialState, reduce } from "../src/lib/store.js";

describe("mergeHistory", () => {
  it("puts stored points before live ones, caps to the limit", () => {
    expect(mergeHistory([1, 2, 3], [4, 5], 4)).toEqual([2, 3, 4, 5]);
    expect(mergeHistory([], [1], 60)).toEqual([1]);
    expect(mergeHistory([1, 2], [], 60)).toEqual([1, 2]);
  });
});
describe("fetchHistory", () => {
  it("calls /api/history with encoded params and token, returns values only", async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ points: [[1, 10], [2, 20]] }), { status: 200 }));
    const v = await fetchHistory({ source: "s a", metric: "m", since: 5, limit: 60, token: "tk", fetchImpl: f as never });
    expect(v).toEqual([10, 20]);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/history?source=s%20a&metric=m&since=5&limit=60");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer tk");
  });
  it("returns [] on HTTP errors or network failure", async () => {
    expect(await fetchHistory({ source: "s", metric: "m", since: 0, fetchImpl: (async () => new Response("", { status: 503 })) as never })).toEqual([]);
    expect(await fetchHistory({ source: "s", metric: "m", since: 0, fetchImpl: (async () => { throw new Error("x"); }) as never })).toEqual([]);
  });
});

describe("fetchHistoryBatch", () => {
  it("makes one request per 50 keys with encoded series and token, returns values by key", async () => {
    const f = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ series: { "s a|m": { points: [[1, 10], [2, 20]] } } }), { status: 200 }));
    const out = await fetchHistoryBatch({ keys: ["s a|m"], since: 5, limit: 60, token: "tk", fetchImpl: f as never });
    expect(out.get("s a|m")).toEqual([10, 20]);
    expect(String(f.mock.calls[0]![0])).toBe("/api/history/batch?series=s%20a%7Cm&since=5&limit=60");
    const keys = Array.from({ length: 120 }, (_, i) => `s|m${i}`);
    const g = vi.fn(async () => new Response(JSON.stringify({ series: {} }), { status: 200 }));
    await fetchHistoryBatch({ keys, since: 0, fetchImpl: g as never });
    expect(g).toHaveBeenCalledTimes(3);
  });
  it("returns an empty map on HTTP or network errors", async () => {
    expect((await fetchHistoryBatch({ keys: ["s|m"], since: 0, fetchImpl: (async () => new Response("", { status: 503 })) as never })).size).toBe(0);
    expect((await fetchHistoryBatch({ keys: ["s|m"], since: 0, fetchImpl: (async () => { throw new Error("x"); }) as never })).size).toBe(0);
  });
});

describe("useHistoryPrefill", () => {
  const rd = (metric: string, value: number | string): Reading => ({ source: "sim", metric, value, at: 1 });
  it("fetches all new numeric series in ONE request, once, and merges stored before live", async () => {
    const f = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ series: { "sim|node1.cpu.used_pct": { points: [[1, 1], [2, 2]] } } }), { status: 200 }));
    let s = reduce(initialState, { type: "snapshot", readings: [rd("node1.cpu.used_pct", 5), rd("node1.memory.used_pct", 6), rd("node1.container.state", "up")], alerts: [] });
    const { result, rerender } = renderHook(({ st }) => useHistoryPrefill(st, { fetchImpl: f as never }), { initialProps: { st: s } });
    await waitFor(() => expect(result.current.merged("sim|node1.cpu.used_pct", [5])).toEqual([1, 2, 5]));
    expect(f).toHaveBeenCalledTimes(1);
    const url = decodeURIComponent(String(f.mock.calls[0]![0]));
    expect(url).toContain("sim|node1.cpu.used_pct,sim|node1.memory.used_pct");
    expect(url).not.toContain("container");
    s = reduce(s, { type: "reading", reading: rd("node1.cpu.used_pct", 7) });
    rerender({ st: s });
    await new Promise((r) => setTimeout(r, 30));
    expect(f).toHaveBeenCalledTimes(1);                 // no refetch for known series
    expect(result.current.merged("sim|other", [9])).toEqual([9]); // unknown series: live only
  });
  it("fetches a series that appears later, in a second request", async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ series: {} }), { status: 200 }));
    let s = reduce(initialState, { type: "snapshot", readings: [rd("a", 1)], alerts: [] });
    const { rerender } = renderHook(({ st }) => useHistoryPrefill(st, { fetchImpl: f as never }), { initialProps: { st: s } });
    await waitFor(() => expect(f).toHaveBeenCalledTimes(1));
    s = reduce(s, { type: "reading", reading: rd("b", 2) });
    rerender({ st: s });
    await waitFor(() => expect(f).toHaveBeenCalledTimes(2));
  });
  it("respects the series filter", async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ series: {} }), { status: 200 }));
    const s = reduce(initialState, { type: "snapshot", readings: [rd("a", 1), rd("b", 2)], alerts: [] });
    renderHook(() => useHistoryPrefill(s, { fetchImpl: f as never, filter: (r) => r.metric === "a" }));
    await waitFor(() => expect(f).toHaveBeenCalledTimes(1));
    expect(decodeURIComponent((f.mock.calls[0] as unknown as [string])[0])).toContain("series=sim|a&");
  });
});
