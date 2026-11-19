import { describe, expect, it } from "vitest";
import { Rule } from "@sector-001/core";
import { parseConfig } from "../src/config.js";
import { buildAdapters } from "../src/registry.js";
import { GuardedAdapter } from "../src/adapters/breaker.js";
import { DEFAULT_RULES } from "../src/default-rules.js";
import { RulesEngine } from "../src/rules.js";

const env = { PIHOLE_PASSWORD: "fake-pihole-pass-1", PVE_TOKEN_SECRET: "00000000-fake-0000" };

describe("registry: pihole + proxmox", () => {
  it("builds guarded adapters from config with secrets only via env", () => {
    const y = `adapters:
  - { id: pihole, kind: pihole, baseUrl: "http://192.0.2.53", password: "\${PIHOLE_PASSWORD}", intervalMs: 15000 }
  - { id: pve, kind: proxmox, baseUrl: "https://192.0.2.10:8006", tokenId: "monitor@pve!sector", tokenSecret: "\${PVE_TOKEN_SECRET}", insecureTls: true, intervalMs: 15000 }
`;
    const as = buildAdapters(parseConfig(y, env));
    expect(as.map((a) => a.kind)).toEqual(["pihole", "proxmox"]);
    expect(as.every((a) => a instanceof GuardedAdapter)).toBe(true);
    expect(() => parseConfig(y, {})).toThrow(/PIHOLE_PASSWORD/);
  });
  it("pihole v5 needs a token; proxmox over http is refused at build time", () => {
    expect(() => buildAdapters(parseConfig(`adapters:\n  - { id: p, kind: pihole, baseUrl: "http://192.0.2.53", apiVersion: 5, intervalMs: 15000 }\n`, {}))).toThrow(/token/);
    expect(() => buildAdapters(parseConfig(`adapters:\n  - { id: p, kind: proxmox, baseUrl: "http://192.0.2.10:8006", tokenId: "a@pve!b", tokenSecret: "x", intervalMs: 15000 }\n`, {}))).toThrow(/https/);
  });
});

describe("default rules: infra", () => {
  const eng = () => new RulesEngine(DEFAULT_RULES);
  const ev = (e: RulesEngine, metric: string, value: number | string | boolean, at: number) => e.evaluate({ source: "x", metric, value, at });
  it("all rules remain schema-valid with unique ids", () => {
    for (const r of DEFAULT_RULES) expect(() => Rule.parse(r)).not.toThrow();
    expect(new Set(DEFAULT_RULES.map((r) => r.id)).size).toBe(DEFAULT_RULES.length);
  });
  it("storage over 90% fires, and only clears below 85% (hysteresis)", () => {
    const e = eng();
    expect(ev(e, "proxmox.storage.tank.used_pct", 91, 1).map((a) => a.ruleId)).toContain("proxmox-storage-high");
    expect(ev(e, "proxmox.storage.tank.used_pct", 88, 2).filter((a) => a.ruleId === "proxmox-storage-high")).toEqual([]);
    expect(ev(e, "proxmox.storage.tank.used_pct", 84, 3).filter((a) => a.ruleId === "proxmox-storage-high").map((a) => a.state)).toEqual(["resolved"]);
  });
  it("node offline fires after 30s and resolves when it is up again", () => {
    const e = eng();
    expect(ev(e, "proxmox.node.pve1.state", "down", 0)).toEqual([]);
    expect(ev(e, "proxmox.node.pve1.state", "down", 31_000).map((a) => a.ruleId)).toContain("proxmox-node-down");
    expect(ev(e, "proxmox.node.pve1.state", "up", 32_000).filter((a) => a.ruleId === "proxmox-node-down").map((a) => a.state)).toEqual(["resolved"]);
  });
  it("pihole blocking disabled fires only after 10 minutes, clears when re-enabled", () => {
    const e = eng();
    expect(ev(e, "pihole.blocking", false, 0)).toEqual([]);
    expect(ev(e, "pihole.blocking", false, 9 * 60_000)).toEqual([]);
    expect(ev(e, "pihole.blocking", false, 10 * 60_000 + 1).map((a) => a.ruleId)).toContain("pihole-blocking-off");
    expect(ev(e, "pihole.blocking", true, 11 * 60_000).filter((a) => a.ruleId === "pihole-blocking-off").map((a) => a.state)).toEqual(["resolved"]);
  });
  it("a brief blocking pause (user-initiated 5 min disable) never alerts", () => {
    const e = eng();
    ev(e, "pihole.blocking", false, 0); ev(e, "pihole.blocking", false, 5 * 60_000);
    expect(ev(e, "pihole.blocking", true, 6 * 60_000)).toEqual([]);
  });
});
