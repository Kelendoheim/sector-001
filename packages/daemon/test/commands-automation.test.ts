import { beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { AlertEvent, Adapter, CommandSpec, Rule } from "@sector-001/core";
import { AuditLog } from "../src/commands/audit.js";
import { CommandService } from "../src/commands/service.js";
import { Automation } from "../src/commands/automation.js";
import type { CommandsConfig } from "../src/config.js";

class Fake implements Adapter {
  id = "fake"; kind = "fake"; calls: string[] = [];
  commands: Record<string, CommandSpec> = {
    ping: { name: "ping", description: "p", paramsSchema: z.object({}), physical: false, risk: "low" },
    water: { name: "water", description: "w", paramsSchema: z.object({}), physical: true, risk: "high", irrigation: true },
  };
  async execute(n: string) { this.calls.push(n); return { ok: true }; }
}
const alert = (ruleId: string, state: "firing" | "resolved" = "firing"): AlertEvent => ({ id: "a", ruleId, severity: "info", state, message: "m", plain: "p", source: "s", metric: "m", value: 1, at: 1 });
const rule = (o: Partial<Rule> & { id: string }): Rule => ({ metric: "m", when: { op: ">", value: 0 }, forMs: 0, severity: "info", message: "m", ...o } as Rule);
const pol = (allow: string[], enabled = true): CommandsConfig => ({ enabled, allow, rateLimit: { perMinute: 10 }, autoConfirm: false });

let ad: Fake; let audit: AuditLog; let path: string;
beforeEach(() => { ad = new Fake(); path = join(mkdtempSync(join(tmpdir(), "auto-")), "audit.log"); audit = new AuditLog(path); });
const setup = (rules: Rule[], policy: CommandsConfig) => {
  const svc = new CommandService({ mode: "live", adapters: [ad], policy: { fake: policy }, audit });
  return new Automation(rules, svc);
};
const log = () => readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l));

describe("automation gating", () => {
  it("runs when rule has allowAutomation AND the command is allow-listed; audited with rule actor", async () => {
    const a = setup([rule({ id: "r1", command: { adapter: "fake", command: "ping" }, allowAutomation: true })], pol(["ping"]));
    await a.handle(alert("r1"));
    expect(ad.calls).toEqual(["ping"]);
    expect(log().map((l) => l.event)).toContain("execute");
    expect(log().every((l) => String(l.actor).startsWith("rule:r1"))).toBe(true);
  });
  it("does nothing without allowAutomation (and audits the denial)", async () => {
    const a = setup([rule({ id: "r1", command: { adapter: "fake", command: "ping" } })], pol(["ping"]));
    await a.handle(alert("r1"));
    expect(ad.calls).toEqual([]);
    expect(log()[0]).toMatchObject({ event: "execute", outcome: "denied:automation_not_allowed", actor: "rule:r1" });
  });
  it("refuses when the adapter allow-list lacks the command or commands are disabled", async () => {
    await setup([rule({ id: "r1", command: { adapter: "fake", command: "ping" }, allowAutomation: true })], pol([])).handle(alert("r1"));
    await setup([rule({ id: "r1", command: { adapter: "fake", command: "ping" }, allowAutomation: true })], pol(["ping"], false)).handle(alert("r1"));
    expect(ad.calls).toEqual([]);
    expect(log().map((l) => l.outcome)).toEqual(["denied:not_allowed", "denied:commands_disabled"]);
  });
  it("irrigation commands need allowIrrigation on top of allowAutomation", async () => {
    const base = { command: { adapter: "fake", command: "water" }, allowAutomation: true };
    await setup([rule({ id: "r1", ...base })], pol(["water"])).handle(alert("r1"));
    expect(ad.calls).toEqual([]);
    expect(log()[0]).toMatchObject({ outcome: "denied:irrigation_not_allowed" });
    await setup([rule({ id: "r2", ...base, allowIrrigation: true })], pol(["water"])).handle(alert("r2"));
    expect(ad.calls).toEqual(["water"]);
    // allowIrrigation alone is not enough
    ad.calls = [];
    await setup([rule({ id: "r3", command: base.command, allowIrrigation: true })], pol(["water"])).handle(alert("r3"));
    expect(ad.calls).toEqual([]);
  });
  it("ignores resolved events and rules without a command", async () => {
    const a = setup([rule({ id: "r1", command: { adapter: "fake", command: "ping" }, allowAutomation: true }), rule({ id: "r2" })], pol(["ping"]));
    await a.handle(alert("r1", "resolved")); await a.handle(alert("r2")); await a.handle(alert("unknown"));
    expect(ad.calls).toEqual([]);
  });
});
