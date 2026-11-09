import { describe, expect, it } from "vitest";
import type { AlertEvent, Reading } from "@sector-001/core";
import { initialState, reduce, key, selectNodes } from "../src/lib/store.js";

const rd = (metric: string, value: number | string, at = 1, over: Partial<Reading> = {}): Reading => ({ source: "sim", metric, value, at, ...over });
const al = (state: "firing" | "resolved", id: string, over: Partial<AlertEvent> = {}): AlertEvent => ({
  id, ruleId: "mem-high", severity: "critical", state, message: "Hull breach", plain: "mem 97%", source: "sim", metric: "node2.memory.used_pct", value: 97, at: 1, ...over,
});

describe("store", () => {
  it("hello sets mode; snapshot replaces readings and seeds history", () => {
    let s = reduce(initialState, { type: "hello", version: "0", mode: "demo" });
    expect(s.mode).toBe("demo");
    s = reduce(s, { type: "snapshot", readings: [rd("node1.cpu.used_pct", 20)], alerts: [] });
    expect(s.readings.get(key(rd("node1.cpu.used_pct", 0)))!.value).toBe(20);
    expect(s.history.get("sim|node1.cpu.used_pct")).toEqual([20]);
  });
  it("reading updates latest and appends numeric history capped at 60", () => {
    let s = initialState;
    for (let i = 0; i < 70; i++) s = reduce(s, { type: "reading", reading: rd("node1.cpu.used_pct", i, i) });
    expect(s.history.get("sim|node1.cpu.used_pct")).toHaveLength(60);
    expect(s.history.get("sim|node1.cpu.used_pct")!.at(-1)).toBe(69);
  });
  it("string readings are kept but not charted", () => {
    const s = reduce(initialState, { type: "reading", reading: rd("node1.container.state", "up") });
    expect(s.readings.size).toBe(1);
    expect(s.history.has("sim|node1.container.state")).toBe(false);
  });
  it("firing alerts are active until resolved; log keeps both newest first", () => {
    let s = reduce(initialState, { type: "alert", alert: al("firing", "a1") });
    expect([...s.active.keys()]).toEqual(["mem-high|sim|node2.memory.used_pct"]);
    s = reduce(s, { type: "alert", alert: al("resolved", "a2", { at: 2, value: 40 }) });
    expect(s.active.size).toBe(0);
    expect(s.alerts.map((a) => a.id)).toEqual(["a2", "a1"]);
  });
  it("snapshot rebuilds active alerts from the alert history", () => {
    const s = reduce(initialState, { type: "snapshot", readings: [], alerts: [al("firing", "a1"), al("firing", "b1", { ruleId: "cpu", metric: "node1.cpu.used_pct" }), al("resolved", "a2", { at: 2 })] });
    expect([...s.active.keys()]).toEqual(["cpu|sim|node1.cpu.used_pct"]);
  });
  it("selectNodes groups node metrics by node number", () => {
    let s = initialState;
    for (const r of [rd("node2.cpu.used_pct", 10), rd("node2.memory.used_pct", 50), rd("node1.cpu.used_pct", 5), rd("node2.container.state", "up"), rd("dns.queries_blocked_pct", 20)])
      s = reduce(s, { type: "reading", reading: r });
    const nodes = selectNodes(s);
    expect(nodes.map((n) => n.id)).toEqual(["node1", "node2"]);
    expect(nodes[1]).toMatchObject({ cpu: 10, memory: 50, container: "up" });
  });
  it("connection flag is tracked", () => {
    expect(reduce(initialState, { type: "connection", connected: true }).connected).toBe(true);
  });
});
