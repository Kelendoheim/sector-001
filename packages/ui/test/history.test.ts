import { describe, expect, it, vi } from "vitest";
import { fetchHistory, mergeHistory } from "../src/lib/history.js";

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
