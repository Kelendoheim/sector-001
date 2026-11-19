import { describe, expect, it } from "vitest";
import { Rule } from "@sector-001/core";
import { DEFAULT_RULES } from "../src/default-rules.js";
import { RulesEngine } from "../src/rules.js";

describe("default rule pack", () => {
  it("every rule is schema-valid with unique ids and plain text", () => {
    for (const r of DEFAULT_RULES) expect(() => Rule.parse(r)).not.toThrow();
    expect(new Set(DEFAULT_RULES.map((r) => r.id)).size).toBe(DEFAULT_RULES.length);
    expect(DEFAULT_RULES.every((r) => r.plain)).toBe(true);
  });
  it("fires on a real host's memory, disk and a down adapter, and on a down container", () => {
    const e = new RulesEngine(DEFAULT_RULES);
    const fire = (source: string, metric: string, value: number | string | boolean) => e.evaluate({ source, metric, value, at: 1 }).filter((a) => a.state === "firing").map((a) => a.ruleId);
    expect(fire("home", "homeserver.memory.used_pct", 95)).toContain("mem-high");
    expect(fire("home", "homeserver.disk.used_pct", 95)).toContain("disk-high");
    expect(fire("docker", "adapter.up", false)).toEqual([]);          // needs to persist 15s first
    expect(e.evaluate({ source: "docker", metric: "adapter.up", value: false, at: 16_000 }).map((a) => a.ruleId)).toContain("adapter-down");
    expect(fire("docker", "docker.container.web.state", "down")).toContain("ctr-down");
  });
  it("does not fire for healthy values", () => {
    const e = new RulesEngine(DEFAULT_RULES);
    expect(e.evaluate({ source: "home", metric: "homeserver.disk.used_pct", value: 50, at: 1 })).toEqual([]);
    expect(e.evaluate({ source: "home", metric: "adapter.up", value: true, at: 1 })).toEqual([]);
  });

  it("a container that is removed resolves its alert instead of staying down forever", () => {
    const e = new RulesEngine(DEFAULT_RULES);
    e.evaluate({ source: "docker", metric: "docker.container.web.state", value: "down", at: 1 });
    const out = e.evaluate({ source: "docker", metric: "docker.container.web.state", value: "gone", at: 2 });
    expect(out.map((a) => a.state)).toEqual(["resolved"]);
  });

  it("a UniFi device that stays offline raises a warning after 30s, and clears when it returns", () => {
    const e = new RulesEngine(DEFAULT_RULES);
    const ev = (value: string, at: number) => e.evaluate({ source: "unifi", metric: "unifi.device.Garage-AP.state", value, at });
    expect(ev("down", 0)).toEqual([]);
    expect(ev("down", 31_000).map((a) => a.ruleId)).toEqual(["unifi-device-down"]);
    expect(ev("up", 40_000).map((a) => a.state)).toEqual(["resolved"]);
  });

  it("a Cast device offline for 5 minutes raises a caution and resolves when it returns", () => {
    const e = new RulesEngine(DEFAULT_RULES);
    const ev = (value: boolean, at: number) => e.evaluate({ source: "cast", metric: "cast.Living-room.online", value, at });
    expect(ev(false, 0)).toEqual([]);
    expect(ev(false, 200_000)).toEqual([]);
    expect(ev(false, 301_000).map((a) => a.ruleId)).toEqual(["cast-offline"]);
    expect(ev(true, 310_000).map((a) => a.state)).toEqual(["resolved"]);
  });

  it("a brief Cast blip never fires", () => {
    const e = new RulesEngine(DEFAULT_RULES);
    e.evaluate({ source: "cast", metric: "cast.Den.online", value: false, at: 0 });
    expect(e.evaluate({ source: "cast", metric: "cast.Den.online", value: true, at: 60_000 })).toEqual([]);
  });

  it("a TV unreachable for 30 minutes raises an info alert", () => {
    const e = new RulesEngine(DEFAULT_RULES);
    const ev = (value: boolean, at: number) => e.evaluate({ source: "tv", metric: "tv.online", value, at });
    expect(ev(false, 0)).toEqual([]);
    expect(ev(false, 1_801_000).map((a) => a.ruleId)).toEqual(["tv-offline"]);
  });
  it("a Rain Bird zone running over 90 minutes warns, stays firing through flapping, and clears when it stops", () => {
    const e = new RulesEngine(DEFAULT_RULES);
    const ev = (value: number, at: number) => e.evaluate({ source: "rainbird", metric: "rainbird.zone.3.running", value, at });
    const min = 60_000;
    expect(ev(1, 0)).toEqual([]);
    expect(ev(1, 89 * min)).toEqual([]);
    expect(ev(1, 91 * min).map((a) => [a.ruleId, a.severity])).toEqual([["rainbird-zone-long-run", "warning"]]);
    expect(ev(1, 92 * min)).toEqual([]);                       // edge-triggered, no repeat
    expect(ev(0, 93 * min).map((a) => a.state)).toEqual(["resolved"]);
  });
  it("a short Rain Bird run (under 90 minutes) never alerts, and a restart resets the timer", () => {
    const e = new RulesEngine(DEFAULT_RULES);
    const ev = (value: number, at: number) => e.evaluate({ source: "rainbird", metric: "rainbird.zone.1.running", value, at });
    const min = 60_000;
    expect(ev(1, 0)).toEqual([]); expect(ev(1, 60 * min)).toEqual([]); expect(ev(0, 61 * min)).toEqual([]);
    expect(ev(1, 62 * min)).toEqual([]); expect(ev(1, 150 * min)).toEqual([]); // 88 min since restart
  });
  it("the Rain Bird controller being offline for a minute warns, and clears on return", () => {
    const e = new RulesEngine(DEFAULT_RULES);
    const ev = (value: number, at: number) => e.evaluate({ source: "rainbird", metric: "rainbird.online", value, at });
    expect(ev(0, 0)).toEqual([]);
    expect(ev(0, 61_000).map((a) => a.ruleId)).toEqual(["rainbird-offline"]);
    expect(ev(1, 70_000).map((a) => a.state)).toEqual(["resolved"]);
  });
  it("no default rule can start irrigation (no action hooks)", () => {
    expect(JSON.stringify(DEFAULT_RULES)).not.toMatch(/irrigat(e|ion) (start|on)|"action"/);
  });
  it("MEATER target reached fires once with the real numbers, then resolves when the probe is gone", () => {
    const e = new RulesEngine(DEFAULT_RULES);
    const rd = (value: boolean, at: number) => ({ source: "meater", metric: "meater.probe.1.target_reached", value, at, ...(value ? { tags: { internal_c: "90.5", target_c: "90" } } : {}) });
    expect(e.evaluate(rd(false, 1))).toEqual([]);
    const fired = e.evaluate(rd(true, 2));
    expect(fired.map((a) => a.ruleId)).toEqual(["meater-target-reached"]);
    expect(fired[0]!.plain).toContain("90.5\u00b0C"); expect(fired[0]!.plain).toContain("90\u00b0C target");
    expect(fired[0]!.message).toContain("90.5");
    expect(e.evaluate(rd(true, 3))).toEqual([]);                       // edge-triggered
    expect(e.evaluate(rd(false, 4)).map((a) => a.state)).toEqual(["resolved"]);
  });
  it("litter-robot waste drawer warns at 80% with hysteresis, and offline fires after 5 minutes", () => {
    const e = new RulesEngine(DEFAULT_RULES);
    const ev = (metric: string, value: number | boolean, at: number) => e.evaluate({ source: "cat", metric, value, at });
    expect(ev("litterrobot.waste_pct", 79, 0)).toEqual([]);
    expect(ev("litterrobot.waste_pct", 80, 1).map((a) => [a.ruleId, a.state, a.severity])).toEqual([["litterrobot-waste-high", "firing", "warning"]]);
    expect(ev("litterrobot.waste_pct", 78, 2)).toEqual([]);                 // inside the hysteresis band: stays firing
    expect(ev("litterrobot.waste_pct", 69, 3).map((a) => a.state)).toEqual(["resolved"]);
    expect(ev("litterrobot.online", false, 10)).toEqual([]);
    expect(ev("litterrobot.online", false, 310_000).map((a) => a.ruleId)).toEqual(["litterrobot-offline"]);
    expect(ev("litterrobot.online", true, 320_000).map((a) => a.state)).toEqual(["resolved"]);
  });

  it("Hue battery alert has hysteresis: fires below 20%, stays through 25%, clears at 30%", () => {
    const e = new RulesEngine(DEFAULT_RULES);
    const ev = (v: number, at: number) => e.evaluate({ source: "hue", metric: "hue.device.Dimmer-Switch.battery_pct", value: v, at }).map((a) => `${a.ruleId}:${a.state}`);
    expect(ev(25, 0)).toEqual([]);
    expect(ev(19, 1)).toEqual(["hue-battery-low:firing"]);
    expect(ev(25, 2)).toEqual([]); expect(ev(19, 3)).toEqual([]);
    expect(ev(30, 4)).toEqual(["hue-battery-low:resolved"]);
  });
  it("an unreachable Hue light alerts after 2 min and resolves when it returns", () => {
    const e = new RulesEngine(DEFAULT_RULES);
    const ev = (v: boolean, at: number) => e.evaluate({ source: "hue", metric: "hue.light.Porch.reachable", value: v, at }).map((a) => `${a.ruleId}:${a.state}`);
    expect(ev(false, 0)).toEqual([]); expect(ev(false, 121_000)).toEqual(["hue-light-unreachable:firing"]);
    expect(ev(true, 130_000)).toEqual(["hue-light-unreachable:resolved"]);
  });
  it("an unreachable Nanoleaf alerts after 5 min and resolves when it answers", () => {
    const e = new RulesEngine(DEFAULT_RULES);
    const ev = (v: boolean, at: number) => e.evaluate({ source: "nanoleaf", metric: "nanoleaf.online", value: v, at }).map((a) => `${a.ruleId}:${a.state}`);
    expect(ev(false, 0)).toEqual([]); expect(ev(true, 100_000)).toEqual([]);
    expect(ev(false, 200_000)).toEqual([]); expect(ev(false, 400_000)).toEqual([]);
    expect(ev(false, 501_000)).toEqual(["nanoleaf-offline:firing"]);
    expect(ev(true, 510_000)).toEqual(["nanoleaf-offline:resolved"]);
  });
});
