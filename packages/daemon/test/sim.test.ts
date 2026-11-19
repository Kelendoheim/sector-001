import { describe, expect, it } from "vitest";
import { SimAdapter } from "../src/sim.js";
import { Reading } from "@sector-001/core";

describe("SimAdapter", () => {
  it("is deterministic for a seed and emits schema-valid readings", async () => {
    const a = new SimAdapter({ seed: 7, now: () => 1000 });
    const b = new SimAdapter({ seed: 7, now: () => 1000 });
    const ra = await a.poll(); const rb = await b.poll();
    expect(ra).toEqual(rb);
    for (const r of ra) expect(() => Reading.parse(r)).not.toThrow();
    expect(ra.some((r) => r.metric === "node2.memory.used_pct")).toBe(true);
  });
  it("node 2 memory climbs over time so a demo can show a breach", async () => {
    const s = new SimAdapter({ seed: 1, now: () => 0 });
    let last = 0;
    for (let i = 0; i < 50; i++) last = Number((await s.poll()).find((r) => r.metric === "node2.memory.used_pct")!.value);
    expect(last).toBeGreaterThan(85);
  });
});

describe("SimAdapter commands", () => {
  it("declares ping and set-load; set-load overrides a node's CPU reading", async () => {
    const s = new SimAdapter({ seed: 1, now: () => 0 });
    expect(Object.keys(s.commands)).toEqual(["ping", "set-load"]);
    expect(s.commands["set-load"]!.physical).toBe(true);
    expect(await s.execute("ping", {})).toMatchObject({ ok: true });
    expect(await s.execute("set-load", { node: 2, pct: 77 })).toMatchObject({ ok: true });
    expect((await s.poll()).find((r) => r.metric === "node2.cpu.used_pct")!.value).toBe(77);
    expect(await s.execute("bogus", {})).toMatchObject({ ok: false });
  });
});
