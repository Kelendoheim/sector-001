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
});
