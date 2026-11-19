import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createAdapter } from "../src/registry.js";
import { parseConfig } from "../src/config.js";
import { MeaterAdapter } from "../src/adapters/meater.js";

const EMAIL = "cook@example.invalid"; const PASSWORD = "fake-password-123"; const TOKEN = "fake.jwt.token";
let srv: http.Server; let base = "";
const calls: Array<{ method: string; url: string; auth?: string }> = [];
let devices: any[] = []; let validToken = TOKEN; let tokenCounter = 0; let loginStatus = 200; let devicesStatus = 200; let logins = 0;
const DEV_ID = "A".repeat(65);
const probe = (id: string, internal: number, ambient: number, cook: any = { id: "c1", name: "Fake Brisket", state: "Started", temperature: { target: 90, peak: internal }, time: { elapsed: 600, remaining: 1200 } }) =>
  ({ id, temperature: { internal, ambient }, cook, updated_at: 1 });

beforeAll(async () => {
  srv = http.createServer((req, res) => {
    let body = ""; req.on("data", (c) => (body += c));
    req.on("end", () => {
      calls.push({ method: req.method ?? "", url: req.url ?? "", auth: req.headers.authorization });
      const send = (code: number, b: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(b)); };
      if (req.url === "/v1/login" && req.method === "POST") {
        logins++;
        const j = JSON.parse(body);
        if (loginStatus !== 200) return send(loginStatus, { status: "Error" });
        if (j.email !== EMAIL || j.password !== PASSWORD) return send(401, { status: "Unauthorized", data: { message: "bad" } });
        validToken = TOKEN + (tokenCounter ? tokenCounter : "");
        return send(200, { status: "OK", statusCode: 200, data: { token: validToken, userId: "user-xyz" }, meta: {} });
      }
      if (req.url === "/v1/devices") {
        if (devicesStatus !== 200) return send(devicesStatus, {});
        if (req.headers.authorization !== `Bearer ${validToken}`) return send(401, { status: "Unauthorized" });
        return send(200, { status: "OK", statusCode: 200, data: { devices }, meta: {} });
      }
      send(404, {});
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1`;
});
afterAll(() => { srv.close(); });
beforeEach(() => { calls.length = 0; logins = 0; tokenCounter = 0; loginStatus = 200; devicesStatus = 200; validToken = TOKEN; devices = [probe(DEV_ID, 54.4, 120.2)]; });

const mk = (over: object = {}) => new MeaterAdapter({ id: "meater", baseUrl: base, email: EMAIL, password: PASSWORD, now: () => 5, ...over });
const metrics = async (a: MeaterAdapter) => Object.fromEntries((await a.poll()).map((r) => [r.metric, r.value]));

describe("MeaterAdapter", () => {
  it("logs in and reports temperatures in celsius, target, cook state and remaining time", async () => {
    const rs = await mk().poll();
    const m = Object.fromEntries(rs.map((r) => [r.metric, r]));
    expect(m["meater.probe.1.internal_c"]).toMatchObject({ value: 54.4, unit: "°C", source: "meater", at: 5 });
    expect(m["meater.probe.1.ambient_c"]!.value).toBe(120.2);
    expect(m["meater.probe.1.target_c"]!.value).toBe(90);
    expect(m["meater.probe.1.cook_state"]!.value).toBe("Started");
    expect(m["meater.probe.1.remaining_s"]).toMatchObject({ value: 1200, unit: "s" });
    expect(m["meater.probe.1.elapsed_s"]).toBeUndefined();
    expect(m["meater.online"]!.value).toBe(1);
    expect(m["meater.probe.1.target_reached"]!.value).toBe(false);
  });

  it("reuses the token across polls (one login, bearer on every device call)", async () => {
    const a = mk(); await a.poll(); await a.poll(); await a.poll();
    expect(logins).toBe(1);
    expect(calls.filter((c) => c.url === "/v1/devices").every((c) => c.auth === `Bearer ${TOKEN}`)).toBe(true);
  });

  it("re-logs in once when the token is rejected (401) and carries on", async () => {
    const a = mk(); await a.poll();
    validToken = "rotated.token"; // server no longer accepts the cached token; next login issues TOKEN again
    tokenCounter = 0;
    const origLogin = logins;
    // make the next login hand out a token the server accepts
    const m = await metrics(a);
    expect(m["meater.probe.1.internal_c"]).toBe(54.4);
    expect(logins).toBe(origLogin + 1);
  });

  it("an empty device list means no probe is active: no error, online = 0", async () => {
    devices = [];
    const rs = await mk().poll();
    expect(rs.map((r) => r.metric)).toEqual(["meater.online"]);
    expect(rs[0]!.value).toBe(0);
  });

  it("a probe with no cook emits temperatures and cook_state none, without target or remaining", async () => {
    devices = [probe(DEV_ID, 22, 22, null)];
    const m = await metrics(mk());
    expect(m["meater.probe.1.cook_state"]).toBe("none");
    expect(m["meater.probe.1.target_c"]).toBeUndefined();
    expect(m["meater.probe.1.remaining_s"]).toBeUndefined();
    expect(m["meater.probe.1.target_reached"]).toBe(false);
  });

  it("remaining of -1 (still calculating) is not emitted", async () => {
    devices = [probe(DEV_ID, 40, 100, { id: "c", name: "n", state: "Started", temperature: { target: 90, peak: 40 }, time: { elapsed: 5, remaining: -1 } })];
    expect((await metrics(mk()))["meater.probe.1.remaining_s"]).toBeUndefined();
  });

  it("flags target_reached with the real numbers as tags once internal >= target", async () => {
    devices = [probe(DEV_ID, 90.5, 120, { id: "c", name: "n", state: "Started", temperature: { target: 90, peak: 90.5 }, time: { elapsed: 5, remaining: 0 } })];
    const r = (await mk().poll()).find((x) => x.metric === "meater.probe.1.target_reached")!;
    expect(r.value).toBe(true);
    expect(r.tags).toEqual({ internal_c: "90.5", target_c: "90" });
  });

  it("numbers probes stably by order first seen and reports a vanished probe once as gone", async () => {
    const B = "B".repeat(65);
    devices = [probe(DEV_ID, 50, 90), probe(B, 60, 90)];
    const a = mk(); const m1 = await metrics(a);
    expect(m1["meater.probe.2.internal_c"]).toBe(60);
    devices = [probe(B, 61, 90)];
    const m2 = await metrics(a);
    expect(m2["meater.probe.2.internal_c"]).toBe(61);
    expect(m2["meater.probe.1.cook_state"]).toBe("gone");
    expect(m2["meater.probe.1.target_reached"]).toBe(false);
    expect((await metrics(a))["meater.probe.1.cook_state"]).toBeUndefined();
  });

  it("emits no private identifiers: no device id, cook name, user id, email or token", async () => {
    devices = [probe(DEV_ID, 50, 90)];
    const json = JSON.stringify(await mk().poll());
    for (const s of [DEV_ID, "Fake Brisket", "user-xyz", EMAIL, PASSWORD, TOKEN]) expect(json).not.toContain(s);
  });

  it("only uses POST /login and GET /devices", async () => {
    await mk().poll();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(["POST /v1/login", "GET /v1/devices"]);
  });

  it("bad login gives an actionable error that names the env vars but never the secrets", async () => {
    const err = (await mk({ password: "wrong-password-zzz" }).poll().catch((e: Error) => e)) as Error;
    expect(err.message).toMatch(/rejected the email or password.*MEATER_EMAIL.*MEATER_PASSWORD/s);
    for (const s of ["wrong-password-zzz", EMAIL]) expect(err.message).not.toContain(s);
  });

  it("API down (5xx) is reported as a service problem, not a credentials problem", async () => {
    loginStatus = 503;
    const err = (await mk().poll().catch((e: Error) => e)) as Error;
    expect(err.message).toMatch(/MEATER cloud API is unavailable \(HTTP 503\)/);
    expect(err.message).not.toMatch(/password/i);
  });

  it("an unreachable server is reported as unreachable", async () => {
    const err = (await mk({ baseUrl: "http://127.0.0.1:9/v1", timeoutMs: 500 }).poll().catch((e: Error) => e)) as Error;
    expect(err.message).toMatch(/cannot reach the MEATER cloud API/);
  });

  it("rate limiting (429) says so", async () => {
    devicesStatus = 429;
    const err = (await mk().poll().catch((e: Error) => e)) as Error;
    expect(err.message).toMatch(/rate limit.*longer intervalMs/s);
  });

  it("refuses to send credentials over plain http to a non-loopback host, and rejects empty credentials", () => {
    expect(() => mk({ baseUrl: "http://meater.example.com/v1" })).toThrow(/https/);
    expect(() => mk({ email: "" })).toThrow(/MEATER_EMAIL/);
    expect(() => mk({ password: "" })).toThrow(/MEATER_PASSWORD/);
  });

  it("registry builds it from config with ${MEATER_EMAIL}/${MEATER_PASSWORD} refs, and a missing env var is named", () => {
    const yaml = "adapters:\n  - { id: meater, kind: meater, email: \"${MEATER_EMAIL}\", password: \"${MEATER_PASSWORD}\", baseUrl: \"" + base + "\" }";
    const cfg = parseConfig(yaml, { MEATER_EMAIL: EMAIL, MEATER_PASSWORD: PASSWORD });
    expect(createAdapter(cfg.adapters[0]!)).toBeInstanceOf(MeaterAdapter);
    expect(() => parseConfig(yaml, { MEATER_EMAIL: EMAIL })).toThrow(/MEATER_PASSWORD/);
  });
});
