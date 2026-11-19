import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Rule } from "@sector-001/core";
import { RoborockAdapter, RoborockGuard } from "../src/adapters/roborock.js";
import { parseConfig } from "../src/config.js";
import { buildAdapters } from "../src/registry.js";
import { GuardedAdapter } from "../src/adapters/breaker.js";
import { DEFAULT_RULES } from "../src/default-rules.js";
import { RulesEngine } from "../src/rules.js";

const TOKEN = "fake-sidecar-token-0123456789";
let srv: http.Server; let base = "";
const seen: Array<{ method: string; url: string; auth?: string }> = [];
let statusReply: { code: number; body: unknown } = { code: 200, body: {} };
let consReply: { code: number; body: unknown } = { code: 200, body: {} };
let raw: string | undefined; let hang = false;

const okStatus = () => ({ ok: true, needs_login: false, stale: false, age_s: 3, state: "charging", state_code: 8, battery: 87, charging: true, error_code: 0, clean_area_m2: 12.3, clean_duration_s: 1800, duid: "LEAK-duid", map: "LEAK" });
const okCons = () => ({ ok: true, needs_login: false, stale: false, age_s: 3, consumables: { main_brush: { pct_remaining: 50 }, filter: { pct_remaining: 8 } } });

beforeAll(async () => {
  srv = http.createServer((req, res) => {
    seen.push({ method: req.method ?? "", url: req.url ?? "", auth: req.headers.authorization });
    if (hang) return;
    const send = (code: number, body: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(raw ?? JSON.stringify(body)); };
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { ok: false, error: "unauthorized" });
    if (req.url === "/status") return send(statusReply.code, statusReply.body);
    if (req.url === "/consumables") return send(consReply.code, consReply.body);
    send(404, {});
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
});
afterAll(() => { srv.closeAllConnections(); srv.close(); });
beforeEach(() => { seen.length = 0; statusReply = { code: 200, body: okStatus() }; consReply = { code: 200, body: okCons() }; raw = undefined; hang = false; });

const mk = (over: object = {}) => new RoborockAdapter({ id: "vac", baseUrl: base, token: TOKEN, now: () => 7, ...over });
const metrics = async (a: RoborockAdapter) => Object.fromEntries((await a.poll()).map((r) => [r.metric, r.value]));

describe("RoborockAdapter", () => {
  it("emits state, battery, charging, error, area, duration and consumables", async () => {
    const m = await metrics(mk());
    expect(m).toMatchObject({
      "roborock.state": "charging", "roborock.battery": 87, "roborock.charging": true, "roborock.error": 0,
      "roborock.clean_area": 12.3, "roborock.clean_duration_s": 1800, "roborock.data_age_s": 3,
      "roborock.consumable.main_brush_pct": 50, "roborock.consumable.filter_pct": 8, "roborock.needs_login": false,
    });
    expect(m["roborock.battery_discharging_pct"]).toBe(100); // on the charger: low-battery rule cannot fire
  });
  it("battery_discharging_pct equals the battery when not charging", async () => {
    statusReply.body = { ...okStatus(), charging: false, battery: 12 };
    expect((await metrics(mk()))["roborock.battery_discharging_pct"]).toBe(12);
  });
  it("sends only GET with the bearer token, to /status and /consumables", async () => {
    await mk().poll();
    expect(seen.map((s) => [s.method, s.url, s.auth])).toEqual([["GET", "/status", `Bearer ${TOKEN}`], ["GET", "/consumables", `Bearer ${TOKEN}`]]);
  });
  it("never emits unknown sidecar fields (duid, map...) or the token", async () => {
    const out = JSON.stringify(await mk().poll());
    expect(out).not.toMatch(/LEAK|duid|map/); expect(out).not.toContain(TOKEN);
  });
  it("needs_login: throws a fixed error, emits needs_login=true with fixed text, never reads consumables", async () => {
    statusReply.body = { ok: false, needs_login: true };
    const a = mk();
    await expect(a.poll()).rejects.toThrow("Roborock session needs login");
    expect(seen.map((s) => s.url)).toEqual(["/status"]);
    expect(a.needsLogin).toBe(true);
  });
  it("the guard turns needs_login into adapter.up=false plus a fixed-text needs_login reading, and recovers", async () => {
    statusReply.body = { ok: false, needs_login: true };
    const g = new RoborockGuard(mk(), { now: () => 7 });
    const rs = await g.poll();
    expect(rs.find((r) => r.metric === "adapter.up")?.value).toBe(false);
    const nl = rs.find((r) => r.metric === "roborock.needs_login")!;
    expect(nl.value).toBe(true);
    expect(nl.tags).toEqual({ message: "Roborock session expired: run roborock-login on the host, then restart the sidecar" });
    statusReply.body = okStatus();
    const g2 = new RoborockGuard(mk(), { now: () => 8 });
    const ok = await g2.poll();
    expect(ok.find((r) => r.metric === "adapter.up")?.value).toBe(true);
    expect(ok.find((r) => r.metric === "roborock.needs_login")?.value).toBe(false);
  });
  it("401 from the sidecar gives a fixed token message without echoing it", async () => {
    const err = await mk({ token: "wrong-token-wrong-token" }).poll().catch((e: Error) => e);
    expect((err as Error).message).toBe("Roborock sidecar rejected the token (check ROBOROCK_SIDECAR_TOKEN matches the sidecar)");
    expect((err as Error).message).not.toContain("wrong-token");
  });
  it("503 (unavailable) is a fixed error", async () => {
    statusReply = { code: 503, body: { ok: false, needs_login: false, error: "unavailable" } };
    await expect(mk().poll()).rejects.toThrow("Roborock sidecar has no data yet");
  });
  it.each([
    ["battery above 100", { battery: 101 }], ["battery a string", { battery: "87" }], ["state with injection", { state: "<script>alert(1)</script>" }],
    ["negative duration", { clean_duration_s: -1 }], ["NaN-ish area", { clean_area_m2: "12" }], ["missing state", { state: undefined }],
    ["charging not boolean", { charging: "yes" }], ["error code huge", { error_code: 1e12 }],
  ])("rejects an invalid /status (%s) as untrusted input", async (_n, patch) => {
    statusReply.body = { ...okStatus(), ...patch };
    await expect(mk().poll()).rejects.toThrow("Roborock sidecar returned an unexpected response");
  });
  it("rejects invalid consumables and drops odd names", async () => {
    consReply.body = { ...okCons(), consumables: { main_brush: { pct_remaining: 150 } } };
    await expect(mk().poll()).rejects.toThrow("unexpected response");
    consReply.body = { ...okCons(), consumables: { "evil name!": { pct_remaining: 5 } } };
    await expect(mk().poll()).rejects.toThrow("unexpected response");
  });
  it("rejects non-JSON, oversized and hung responses", async () => {
    raw = "<html>nope"; await expect(mk().poll()).rejects.toThrow();
    raw = "x".repeat(2_000_000); await expect(mk().poll()).rejects.toThrow(/too large|invalid JSON|unexpected/);
    raw = undefined; hang = true; await expect(mk({ timeoutMs: 150 }).poll()).rejects.toThrow(/timed out/);
  });
  it("an unreachable sidecar is a fixed error", async () => {
    await expect(mk({ baseUrl: "http://127.0.0.1:1" }).poll()).rejects.toThrow(/unreachable/);
  });
  it("stale data older than the limit still emits readings (age is visible)", async () => {
    statusReply.body = { ...okStatus(), stale: true, age_s: 5000 };
    expect((await metrics(mk()))["roborock.data_age_s"]).toBe(5000);
  });
});

describe("baseUrl is loopback only", () => {
  it.each(["http://192.168.1.5:8008", "http://0.0.0.0:8008", "http://example.com:8008", "https://127.0.0.1:8008", "http://127.0.0.1.evil.com:8008", "http://user:pw@127.0.0.1:8008", "http://127.0.0.1:8008/x", "ftp://127.0.0.1", "not a url", "http://[::]:8008", "http://127.0.0.2:8008"])("refuses %s", (u) => {
    expect(() => mk({ baseUrl: u })).toThrow(/loopback|baseUrl/);
  });
  it.each(["http://127.0.0.1:8008", "http://localhost:8008", "http://[::1]:8008", "http://127.0.0.1:8008/"])("accepts %s", (u) => {
    expect(() => mk({ baseUrl: u })).not.toThrow();
  });
  it("refuses a short or missing token", () => {
    expect(() => mk({ token: "short" })).toThrow(/token/);
    expect(() => mk({ token: "" })).toThrow(/token/);
  });
});

describe("registry", () => {
  const env = { ROBOROCK_SIDECAR_TOKEN: TOKEN };
  const y = (extra = "") => `adapters:\n  - { id: vac, kind: roborock, baseUrl: "http://127.0.0.1:8008", token: "\${ROBOROCK_SIDECAR_TOKEN}", intervalMs: 60000${extra} }\n`;
  it("builds a guarded roborock adapter, token only via env", () => {
    const as = buildAdapters(parseConfig(y(), env));
    expect(as.map((a) => a.kind)).toEqual(["roborock"]);
    expect(as[0]).toBeInstanceOf(GuardedAdapter); expect(as[0]).toBeInstanceOf(RoborockGuard);
    expect(() => parseConfig(y(), {})).toThrow(/ROBOROCK_SIDECAR_TOKEN/);
  });
  it("refuses a non-loopback baseUrl, a missing token and an interval under 30 s at build time", () => {
    expect(() => buildAdapters(parseConfig(y().replace("127.0.0.1", "192.0.2.9"), env))).toThrow(/loopback/);
    expect(() => buildAdapters(parseConfig(`adapters:\n  - { id: vac, kind: roborock, baseUrl: "http://127.0.0.1:8008", intervalMs: 60000 }\n`, {}))).toThrow(/token/);
    expect(() => buildAdapters(parseConfig(y().replace("60000", "5000"), env))).toThrow(/intervalMs/);
  });
});

describe("default rules: roborock", () => {
  const ev = (e: RulesEngine, metric: string, value: number | string | boolean, at: number) => e.evaluate({ source: "vac", metric, value, at });
  const fired = (as: ReturnType<typeof ev>, id: string) => as.filter((a) => a.ruleId === id).map((a) => a.state);
  it("all rules remain schema-valid with unique ids", () => {
    for (const r of DEFAULT_RULES) expect(() => Rule.parse(r)).not.toThrow();
    expect(new Set(DEFAULT_RULES.map((r) => r.id)).size).toBe(DEFAULT_RULES.length);
  });
  it("low battery while not charging: fires under 15, stays until 25 (hysteresis); charging never fires", () => {
    const e = new RulesEngine(DEFAULT_RULES);
    expect(fired(ev(e, "roborock.battery_discharging_pct", 100, 0), "roborock-battery-low")).toEqual([]);
    expect(fired(ev(e, "roborock.battery_discharging_pct", 14, 1), "roborock-battery-low")).toEqual(["firing"]);
    expect(fired(ev(e, "roborock.battery_discharging_pct", 20, 2), "roborock-battery-low")).toEqual([]);
    expect(fired(ev(e, "roborock.battery_discharging_pct", 26, 3), "roborock-battery-low")).toEqual(["resolved"]);
  });
  it("error code present fires after 60 s and resolves at 0", () => {
    const e = new RulesEngine(DEFAULT_RULES);
    expect(fired(ev(e, "roborock.error", 5, 0), "roborock-error")).toEqual([]);
    expect(fired(ev(e, "roborock.error", 5, 61_000), "roborock-error")).toEqual(["firing"]);
    expect(fired(ev(e, "roborock.error", 0, 62_000), "roborock-error")).toEqual(["resolved"]);
  });
  it("consumable under 10% fires, clears at 20%", () => {
    const e = new RulesEngine(DEFAULT_RULES);
    expect(fired(ev(e, "roborock.consumable.filter_pct", 9, 0), "roborock-consumable-low")).toEqual(["firing"]);
    expect(fired(ev(e, "roborock.consumable.filter_pct", 15, 1), "roborock-consumable-low")).toEqual([]);
    expect(fired(ev(e, "roborock.consumable.filter_pct", 21, 2), "roborock-consumable-low")).toEqual(["resolved"]);
  });
  it("stuck (paused 30 min / error state 5 min) and offline (device_offline 10 min, stale data 10 min)", () => {
    const e = new RulesEngine(DEFAULT_RULES);
    ev(e, "roborock.state", "paused", 0);
    expect(fired(ev(e, "roborock.state", "paused", 31 * 60_000), "roborock-stuck")).toEqual(["firing"]);
    expect(fired(ev(e, "roborock.state", "charging", 32 * 60_000), "roborock-stuck")).toEqual(["resolved"]);
    const f = new RulesEngine(DEFAULT_RULES);
    ev(f, "roborock.state", "device_offline", 0);
    expect(fired(ev(f, "roborock.state", "device_offline", 11 * 60_000), "roborock-offline")).toEqual(["firing"]);
    const g = new RulesEngine(DEFAULT_RULES);
    ev(g, "roborock.data_age_s", 1000, 0);
    expect(fired(ev(g, "roborock.data_age_s", 1000, 11 * 60_000), "roborock-data-stale")).toEqual(["firing"]);
    expect(fired(ev(g, "roborock.data_age_s", 30, 12 * 60_000), "roborock-data-stale")).toEqual(["resolved"]);
  });
  it("needs_login fires after 1 minute and clears when logged in again", () => {
    const e = new RulesEngine(DEFAULT_RULES);
    ev(e, "roborock.needs_login", true, 0);
    expect(fired(ev(e, "roborock.needs_login", true, 61_000), "roborock-needs-login")).toEqual(["firing"]);
    expect(fired(ev(e, "roborock.needs_login", false, 62_000), "roborock-needs-login")).toEqual(["resolved"]);
  });
});
