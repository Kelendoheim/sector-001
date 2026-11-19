import { describe, expect, it } from "vitest";
import type { Adapter, Reading } from "@sector-001/core";
import { GuardedAdapter } from "../src/adapters/breaker.js";

function flaky(plan: Array<"ok" | "fail" | "hang">): Adapter & { calls: number } {
  return { id: "x", kind: "t", calls: 0, async poll() {
    const step = plan[Math.min(this.calls++, plan.length - 1)];
    if (step === "fail") throw new Error("boom token=SECRET123");
    if (step === "hang") return new Promise<Reading[]>(() => {});
    return [{ source: "x", metric: "m", value: 1, at: 1 }];
  } } as Adapter & { calls: number };
}
const up = (rs: Reading[]) => rs.find((r) => r.metric === "adapter.up")?.value;

describe("GuardedAdapter", () => {
  it("passes readings through and reports adapter.up = true", async () => {
    const g = new GuardedAdapter(flaky(["ok"]), { now: () => 0 });
    const rs = await g.poll();
    expect(rs.some((r) => r.metric === "m")).toBe(true);
    expect(up(rs)).toBe(true);
  });
  it("a failure yields adapter.up = false and never throws or leaks the error text", async () => {
    const g = new GuardedAdapter(flaky(["fail"]), { now: () => 0 });
    const rs = await g.poll();
    expect(up(rs)).toBe(false);
    expect(JSON.stringify(rs)).not.toContain("SECRET123");
  });
  it("times out a hung adapter", async () => {
    const g = new GuardedAdapter(flaky(["hang"]), { now: () => 0, timeoutMs: 20 });
    expect(up(await g.poll())).toBe(false);
  });
  it("opens after the threshold and stops calling the inner adapter until the cooldown passes", async () => {
    let t = 0; const inner = flaky(["fail", "fail", "fail", "ok"]);
    const g = new GuardedAdapter(inner, { now: () => t, failThreshold: 3, baseCooldownMs: 10_000 });
    for (let i = 0; i < 3; i++) await g.poll();
    expect(inner.calls).toBe(3);
    t = 5_000; expect(up(await g.poll())).toBe(false); expect(inner.calls).toBe(3); // open: not called
    t = 10_001; const rs = await g.poll();                                          // half-open probe
    expect(inner.calls).toBe(4); expect(up(rs)).toBe(true);
    t = 10_002; await g.poll(); expect(inner.calls).toBe(5);                        // closed again
  });
  it("doubles the cooldown after a failed probe, up to a cap", async () => {
    let t = 0; const inner = flaky(["fail"]);
    const g = new GuardedAdapter(inner, { now: () => t, failThreshold: 1, baseCooldownMs: 1000, maxCooldownMs: 3000 });
    await g.poll();                 // fail #1 opens for 1000
    t = 1001; await g.poll();       // probe fails, cooldown 2000
    t = 2500; await g.poll(); expect(inner.calls).toBe(2); // still open (needs 3001)
    t = 3002; await g.poll(); expect(inner.calls).toBe(3); // probe fails, cooldown capped at 3000
    t = 6002; await g.poll(); expect(inner.calls).toBe(4);
  });
});

describe("GuardedAdapter.subscribe", () => {
  function pushy() {
    let emit: ((r: Reading) => void) | undefined; let unsubbed = 0;
    const inner: Adapter = { id: "x", kind: "t", subscribe(e) { emit = e; return () => { unsubbed++; }; } };
    return { inner, push: (r: Reading) => emit!(r), unsubbed: () => unsubbed };
  }
  it("does not expose subscribe when the inner adapter has none", () => {
    expect(new GuardedAdapter(flaky(["ok"])).subscribe).toBeUndefined();
  });
  it("forwards readings, marks adapter.up true once, and unsubscribes the inner adapter", () => {
    const p = pushy(); const g = new GuardedAdapter(p.inner, { now: () => 5 });
    const got: Reading[] = [];
    const off = g.subscribe!((r) => got.push(r));
    p.push({ source: "x", metric: "m", value: 1, at: 1 });
    p.push({ source: "x", metric: "m", value: 2, at: 2 });
    expect(got.filter((r) => r.metric === "m")).toHaveLength(2);
    expect(got.filter((r) => r.metric === "adapter.up")).toEqual([{ source: "x", metric: "adapter.up", value: true, at: 5 }]);
    off(); expect(p.unsubbed()).toBe(1);
  });
  it("a throwing subscribe yields adapter.up=false without leaking the error text", () => {
    const inner: Adapter = { id: "x", kind: "t", subscribe() { throw new Error("boom token=SECRET123"); } };
    const got: Reading[] = [];
    const off = new GuardedAdapter(inner, { now: () => 0 }).subscribe!((r) => got.push(r));
    expect(got).toEqual([{ source: "x", metric: "adapter.up", value: false, at: 0 }]);
    expect(JSON.stringify(got)).not.toContain("SECRET123");
    expect(() => off()).not.toThrow();
  });
  it("a throwing downstream emit or unsubscribe never propagates", () => {
    const p = pushy(); const g = new GuardedAdapter(p.inner);
    const off = g.subscribe!(() => { throw new Error("sink"); });
    expect(() => p.push({ source: "x", metric: "m", value: 1, at: 1 })).not.toThrow();
    expect(() => off()).not.toThrow();
  });
});
