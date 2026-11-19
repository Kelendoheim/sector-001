import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { NanoleafAdapter } from "../src/adapters/nanoleaf.js";

const TOKEN = "FakeNanoleafToken0123456789abcdef";
let srv: http.Server; let host = "";
const calls: Array<{ method: string; url: string; body?: string }> = [];
let ctMax = 6500;
let mode: "ok" | "401" | "500" | "slow" | "huge" | "badjson" | "put400" | "putleak" = "ok";
const info = () => ({
  name: "Fake Canvas", serialNo: "S000", firmwareVersion: "9.9.9",
  state: { on: { value: true }, brightness: { value: 60, max: 100, min: 0 }, ct: { value: 4000, max: ctMax, min: 1200 }, colorMode: "ct" },
  effects: { select: "Northern Lights", effectsList: ["Northern Lights", "Snowfall", "Warm Glow"] },
  panelLayout: { layout: { numPanels: 9, sideLength: 100 } },
});

beforeAll(async () => {
  srv = http.createServer((req, res) => {
    let body = ""; req.on("data", (c) => (body += c));
    req.on("end", () => {
      calls.push({ method: req.method ?? "", url: req.url ?? "", body: body || undefined });
      if (!req.url?.startsWith(`/api/v1/${TOKEN}`)) { res.statusCode = 401; return res.end("{}"); }
      if (mode === "401") { res.statusCode = 401; return res.end("bad token " + TOKEN); }
      if (mode === "500") { res.statusCode = 500; return res.end("secret internal 10.9.9.9"); }
      if (mode === "slow") return; // never answers
      if (mode === "huge") { res.statusCode = 200; return res.end("x".repeat(3 * 1024 * 1024)); }
      if (mode === "badjson") { res.statusCode = 200; return res.end("<html>"); }
      if (req.method === "PUT") {
        if (mode === "put400") { res.statusCode = 400; return res.end("nope"); }
        if (mode === "putleak") { res.statusCode = 500; return res.end(`leak ${TOKEN} 127.0.0.1`); }
        res.statusCode = 204; return res.end();
      }
      res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(info()));
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  host = `127.0.0.1:${(srv.address() as AddressInfo).port}`;
});
afterAll(() => { srv.closeAllConnections(); srv.close(); });
beforeEach(() => { ctMax = 6500; calls.length = 0; mode = "ok"; });

const make = (extra: Partial<ConstructorParameters<typeof NanoleafAdapter>[0]> = {}) => new NanoleafAdapter({ id: "nl", host, token: TOKEN, timeoutMs: 500, now: () => 1000, ...extra });
const val = (rs: Array<{ metric: string; value: unknown }>, m: string) => rs.find((r) => r.metric === m)?.value;
const puts = () => calls.filter((c) => c.method !== "GET");

describe("NanoleafAdapter read", () => {
  it("emits on, brightness, ct, effect, panels, online from one GET", async () => {
    const rs = await make().poll();
    expect(val(rs, "nanoleaf.on")).toBe(true); expect(val(rs, "nanoleaf.brightness")).toBe(60);
    expect(val(rs, "nanoleaf.ct")).toBe(4000); expect(val(rs, "nanoleaf.effect")).toBe("Northern Lights");
    expect(val(rs, "nanoleaf.panels")).toBe(9); expect(val(rs, "nanoleaf.online")).toBe(true);
    expect(calls).toEqual([{ method: "GET", url: `/api/v1/${TOKEN}/`, body: undefined }]);
    const text = JSON.stringify(rs);
    expect(text).not.toContain(TOKEN); expect(text).not.toContain("S000"); expect(text).not.toContain("9.9.9");
  });
  it("reports online=false when the controller is unreachable or times out", async () => {
    srv.closeAllConnections();
    const dead = new NanoleafAdapter({ id: "nl", host: "127.0.0.1:1", token: TOKEN, timeoutMs: 300 });
    expect(val(await dead.poll(), "nanoleaf.online")).toBe(false);
    mode = "slow";
    expect(val(await make({ timeoutMs: 150 }).poll(), "nanoleaf.online")).toBe(false);
  });
  it("throws fixed text for a rejected token, 500, oversized or invalid body (no server text, token or host)", async () => {
    for (const [m, re] of [["401", /rejected the auth token/], ["500", /reported an error/], ["huge", /too large/], ["badjson", /invalid JSON/]] as const) {
      mode = m;
      const err = await make({ maxBodyBytes: 64 * 1024 }).poll().then(() => "", (e: Error) => e.message);
      expect(err).toMatch(re); expect(err).not.toContain(TOKEN); expect(err).not.toContain("10.9.9.9"); expect(err).not.toContain("127.0.0.1");
    }
  });
  it("validates construction without leaking the token", () => {
    expect(() => make({ token: "" })).toThrow(/NANOLEAF_TOKEN/);
    expect(() => make({ token: "bad token/../x" })).toThrow(/format/);
    expect(() => make({ host: "http://1.2.3.4" })).toThrow(/bare/);
    try { make({ token: "bad/../x" }); } catch (e) { expect((e as Error).message).not.toContain("bad/"); }
  });
  it("read-only when disabled: no commands, execute throws, and only GETs are ever sent", async () => {
    const a = make();
    expect(a.commands).toBeUndefined();
    await expect(a.execute("nanoleaf.set", { on: false })).rejects.toThrow(/not enabled/);
    await expect(a.execute("nanoleaf.effect", { name: "Snowfall" })).rejects.toThrow(/not enabled/);
    await a.poll(); await a.poll();
    expect(calls.length).toBe(2); expect(puts()).toEqual([]);
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });
});

describe("NanoleafAdapter commands (opt-in)", () => {
  const on = () => make({ commandsEnabled: true });
  it("declares both commands, physical, strict schemas with ranges", () => {
    const c = on().commands!;
    expect(Object.keys(c).sort()).toEqual(["nanoleaf.effect", "nanoleaf.set"]);
    expect(c["nanoleaf.set"]!.physical).toBe(true);
    const s = c["nanoleaf.set"]!.paramsSchema;
    expect(s.safeParse({ on: true, brightness: 50, colorTemp: 2700 }).success).toBe(true);
    for (const bad of [{}, { brightness: 101 }, { brightness: -1 }, { colorTemp: 1199 }, { colorTemp: 6501 }, { on: true, extra: 1 }, { on: "yes" }]) expect(s.safeParse(bad).success).toBe(false);
  });
  it("set sends one PUT /state with only the requested fields", async () => {
    const r = await on().execute("nanoleaf.set", { on: true, brightness: 30, colorTemp: 2700 });
    expect(r).toEqual({ ok: true, message: "panels updated" });
    expect(puts()).toHaveLength(1);
    expect(puts()[0]).toMatchObject({ method: "PUT", url: `/api/v1/${TOKEN}/state` });
    expect(JSON.parse(puts()[0]!.body!)).toEqual({ on: { value: true }, brightness: { value: 30 }, ct: { value: 2700 } });
  });
  it("refuses colour temperature outside the device range without a PUT", async () => {
    ctMax = 4000;
    const r = await on().execute("nanoleaf.set", { colorTemp: 5000 });
    expect(r).toEqual({ ok: false, message: "colour temperature outside this device's range" }); expect(puts()).toEqual([]);
    expect((await on().execute("nanoleaf.set", { colorTemp: 4000 })).ok).toBe(true);
  });
  it("effect validates against the fetched list and PUTs /effects", async () => {
    const a = on();
    expect((await a.execute("nanoleaf.effect", { name: "Nope" })).message).toBe("unknown effect name");
    expect(puts()).toEqual([]);
    expect(await a.execute("nanoleaf.effect", { name: "Snowfall" })).toEqual({ ok: true, message: "effect activated" });
    expect(JSON.parse(puts()[0]!.body!)).toEqual({ select: "Snowfall" });
    expect(puts()[0]!.url).toBe(`/api/v1/${TOKEN}/effects`);
  });
  it("refuses invalid params and unknown commands without I/O", async () => {
    const a = on();
    expect((await a.execute("nanoleaf.set", { brightness: 500 })).message).toBe("invalid params");
    expect((await a.execute("nanoleaf.zap", {})).message).toBe("unknown command");
    expect(calls).toEqual([]);
  });
  it("maps failures to fixed messages with no server text, token or host", async () => {
    const a = on(); await a.poll();
    for (const [m, msg] of [["put400", "controller refused the change"], ["putleak", "controller reported an error"], ["401", "controller rejected the auth token"]] as const) {
      mode = m; const r = await a.execute("nanoleaf.set", { on: false });
      expect(r).toEqual({ ok: false, message: msg }); expect(JSON.stringify(r)).not.toContain(TOKEN);
    }
    mode = "slow"; expect((await make({ commandsEnabled: true, timeoutMs: 150 }).execute("nanoleaf.set", { on: false })).message).toBe("controller unreachable");
    mode = "ok"; const dead = new NanoleafAdapter({ id: "n", host: "127.0.0.1:1", token: TOKEN, commandsEnabled: true, timeoutMs: 200 });
    expect(await dead.execute("nanoleaf.set", { on: true })).toEqual({ ok: false, message: "controller unreachable" });
  });
});
