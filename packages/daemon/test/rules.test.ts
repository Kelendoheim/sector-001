import { describe, expect, it } from "vitest";
import type { Reading, Rule } from "@sector-001/core";
import { RulesEngine } from "../src/rules.js";

const rule = (over: Partial<Rule> = {}): Rule => ({
  id: "mem-high", metric: "node2.memory.used_pct", when: { op: ">", value: 90 },
  forMs: 0, severity: "critical",
  message: "Hull breach on {source}: {metric} at {value}{unit}", ...over,
});
const r = (value: number, at: number, over: Partial<Reading> = {}): Reading =>
  ({ source: "sim", metric: "node2.memory.used_pct", value, unit: "%", at, ...over });

describe("RulesEngine", () => {
  it("fires once when the predicate becomes true, with themed and plain text", () => {
    const e = new RulesEngine([rule()]);
    expect(e.evaluate(r(50, 0))).toEqual([]);
    const out = e.evaluate(r(95, 1000));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ ruleId: "mem-high", state: "firing", severity: "critical", source: "sim", value: 95 });
    expect(out[0]!.message).toBe("Hull breach on sim: node2.memory.used_pct at 95%");
    expect(out[0]!.plain).toContain("95");
    expect(e.evaluate(r(96, 2000))).toEqual([]); // no repeat while still firing
  });

  it("resolves when the predicate becomes false again", () => {
    const e = new RulesEngine([rule()]);
    e.evaluate(r(95, 0));
    const out = e.evaluate(r(40, 1000));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ state: "resolved", value: 40 });
  });

  it("only fires after the condition holds for forMs", () => {
    const e = new RulesEngine([rule({ forMs: 5000 })]);
    expect(e.evaluate(r(95, 0))).toEqual([]);
    expect(e.evaluate(r(95, 4000))).toEqual([]);
    expect(e.evaluate(r(95, 5000))).toHaveLength(1);
  });

  it("a dip below the threshold resets the pending timer", () => {
    const e = new RulesEngine([rule({ forMs: 5000 })]);
    e.evaluate(r(95, 0));
    e.evaluate(r(10, 3000));
    expect(e.evaluate(r(95, 6000))).toEqual([]);
    expect(e.evaluate(r(95, 11000))).toHaveLength(1);
  });

  it("matches prefix wildcards and tracks each metric+source separately", () => {
    const e = new RulesEngine([rule({ metric: "*.memory.used_pct" })]);
    const a = e.evaluate(r(95, 0, { metric: "node1.memory.used_pct" }));
    const b = e.evaluate(r(95, 0, { metric: "node2.memory.used_pct" }));
    expect(a).toHaveLength(1); expect(b).toHaveLength(1);
    expect(a[0]!.metric).not.toBe(b[0]!.metric);
    expect(e.evaluate(r(10, 1, { metric: "node1.memory.used_pct" }))[0]).toMatchObject({ state: "resolved", metric: "node1.memory.used_pct" });
  });

  it("ignores readings whose type does not suit the predicate", () => {
    const e = new RulesEngine([rule()]);
    expect(e.evaluate({ ...r(0, 0), value: "n/a" })).toEqual([]);
  });

  it("source filter restricts a rule", () => {
    const e = new RulesEngine([rule({ source: "unifi" })]);
    expect(e.evaluate(r(99, 0))).toEqual([]);
    expect(e.evaluate(r(99, 1, { source: "unifi" }))).toHaveLength(1);
  });

  it("supports boolean and string equality (e.g. a container reporting 'down')", () => {
    const e = new RulesEngine([rule({ metric: "ctr.state", when: { op: "==", value: "down" }, severity: "warning", message: "{metric} is {value}" })]);
    expect(e.evaluate({ source: "docker", metric: "ctr.state", value: "up", at: 0 })).toEqual([]);
    expect(e.evaluate({ source: "docker", metric: "ctr.state", value: "down", at: 1 })[0]!.message).toBe("ctr.state is down");
  });

  it("hysteresis: stays firing until clearWhen holds, so a value hovering at the threshold does not flap", () => {
    const e = new RulesEngine([rule({ clearWhen: { op: "<", value: 85 } })]);
    expect(e.evaluate(r(91, 0))).toHaveLength(1);
    expect(e.evaluate(r(89, 1))).toEqual([]);   // below 90 but not below 85: still firing
    expect(e.evaluate(r(91, 2))).toEqual([]);   // no re-fire
    const out = e.evaluate(r(80, 3));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ state: "resolved", value: 80 });
  });

  it("resolved messages are short and do not repeat the warning text", () => {
    const e = new RulesEngine([rule()]);
    e.evaluate(r(95, 0));
    const out = e.evaluate(r(40, 1));
    expect(out[0]!.message).toBe("All clear: node2.memory.used_pct at 40%");
  });

  it("resolved events describe the current value, not the firing condition", () => {
    const e = new RulesEngine([rule({ plain: "{source} {metric} is {value}{unit}, above 90%" })]);
    e.evaluate(r(95, 0));
    const out = e.evaluate(r(40, 1));
    expect(out[0]!.plain).toBe("sim node2.memory.used_pct is now 40% (was firing)");
  });
});
