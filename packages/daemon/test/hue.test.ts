import { afterAll, beforeAll, describe, expect, it } from "vitest";
import https from "node:https";
import type { ServerResponse } from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Reading } from "@sector-001/core";
import { HueAdapter } from "../src/adapters/hue.js";

const KEY = "fake-hue-app-key-0123456789";
let dir = ""; let cert = ""; let srv: https.Server; let host = ""; let port = 0;
const calls: Array<{ method: string; url: string; key: string | undefined }> = [];
const streams = new Set<ServerResponse>();
let streamConnects = 0;

type Res = Record<string, any>;
let data: Record<string, Res[]> = {};

const ref = (rid: string, rtype: string) => ({ rid, rtype });
const reset = () => {
  calls.length = 0; streamConnects = 0;
  data = {
    device: [
      { id: "dev-l1", metadata: { name: "Desk Lamp" }, services: [ref("l1", "light"), ref("z1", "zigbee_connectivity")] },
      { id: "dev-l2", metadata: { name: "Ceiling A" }, services: [ref("l2", "light"), ref("z2", "zigbee_connectivity")] },
      { id: "dev-l3", metadata: { name: "Ceiling B" }, services: [ref("l3", "light"), ref("z3", "zigbee_connectivity")] },
      { id: "dev-l4", metadata: { name: "Porch" }, services: [ref("l4", "light"), ref("z4", "zigbee_connectivity")] },
      { id: "dev-s1", metadata: { name: "Hall Sensor" }, services: [ref("m1", "motion"), ref("t1", "temperature"), ref("p1", "device_power")] },
      { id: "dev-s2", metadata: { name: "Dimmer Switch" }, services: [ref("p2", "device_power")] },
    ],
    light: [
      { id: "l1", owner: ref("dev-l1", "device"), metadata: { name: "Desk Lamp" }, on: { on: true }, dimming: { brightness: 80 } },
      { id: "l2", owner: ref("dev-l2", "device"), metadata: { name: "Ceiling A" }, on: { on: true }, dimming: { brightness: 40 } },
      { id: "l3", owner: ref("dev-l3", "device"), metadata: { name: "Ceiling B" }, on: { on: false }, dimming: { brightness: 100 } },
      { id: "l4", owner: ref("dev-l4", "device"), metadata: { name: "Porch" }, on: { on: true }, dimming: { brightness: 90 } },
    ],
    zigbee_connectivity: [
      { id: "z1", owner: ref("dev-l1", "device"), status: "connected" }, { id: "z2", owner: ref("dev-l2", "device"), status: "connected" },
      { id: "z3", owner: ref("dev-l3", "device"), status: "connected" }, { id: "z4", owner: ref("dev-l4", "device"), status: "connectivity_issue" },
    ],
    room: [
      { id: "r1", metadata: { name: "Living Room" }, children: [ref("dev-l1", "device"), ref("dev-l2", "device"), ref("dev-l3", "device")], services: [ref("g1", "grouped_light")] },
      { id: "r2", metadata: { name: "Porch Area" }, children: [ref("dev-l4", "device")], services: [] },
    ],
    zone: [{ id: "zn1", metadata: { name: "Downstairs" }, children: [ref("l1", "light"), ref("l2", "light")], services: [] }],
    motion: [{ id: "m1", owner: ref("dev-s1", "device"), enabled: true, motion: { motion: false, motion_valid: true } }],
    temperature: [{ id: "t1", owner: ref("dev-s1", "device"), temperature: { temperature: 21.46, temperature_valid: true } }],
    device_power: [
      { id: "p1", owner: ref("dev-s1", "device"), power_state: { battery_state: "normal", battery_level: 88 } },
      { id: "p2", owner: ref("dev-s2", "device"), power_state: { battery_state: "low", battery_level: 12 } },
    ],
  };
};
const push = (events: unknown[]) => { for (const s of streams) s.write(`id: 1:0\ndata: ${JSON.stringify(events)}\n\n`); };
const upd = (id: string, type: string, patch: object) => ({ type: "update", id: "e", creationtime: "x", data: [{ id, type, ...patch }] });
const until = async (f: () => boolean, ms = 4000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error("timeout waiting"); await new Promise((r) => setTimeout(r, 10)); } };

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "s001-hue-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-subj", "/CN=fake-hue", "-addext", "subjectAltName=IP:127.0.0.1", "-days", "2"], { stdio: "ignore" });
  cert = readFileSync(join(dir, "c.pem"), "utf8");
  srv = https.createServer({ key: readFileSync(join(dir, "k.pem")), cert }, (req, res) => {
    const u = new URL(req.url ?? "/", "https://x");
    const key = req.headers["hue-application-key"] as string | undefined;
    calls.push({ method: req.method ?? "", url: u.pathname + u.search, key });
    const send = (code: number, body: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (key !== KEY) return send(403, { errors: [{ description: "unauthorized user" }] });
    if (u.pathname === "/eventstream/clip/v2") {
      streamConnects++;
      res.writeHead(200, { "content-type": "text/event-stream" }); res.write(": hi\n\n"); streams.add(res);
      res.on("close", () => streams.delete(res)); return;
    }
    const m = /^\/clip\/v2\/resource\/([a-z_]+)$/.exec(u.pathname);
    if (m && m[1]! in data) return send(200, { errors: [], data: data[m[1]!] });
    send(404, { errors: [{ description: "nope" }] });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  port = (srv.address() as AddressInfo).port; host = `127.0.0.1:${port}`;
});
afterAll(() => { for (const s of streams) s.destroy(); srv.close(); rmSync(dir, { recursive: true, force: true }); });

const mk = (over: object = {}) => new HueAdapter({ id: "hue", host, appKey: KEY, insecureTls: true, now: () => 7, reconnectBaseMs: 20, reconnectMaxMs: 80, ...over });
const metrics = async (a: HueAdapter) => Object.fromEntries((await a.poll()).map((r) => [r.metric, r.value]));

describe("HueAdapter poll", () => {
  it("rejects an empty key and a host with scheme/path", () => {
    expect(() => new HueAdapter({ id: "h", host, appKey: "" })).toThrow(/appKey|HUE_APP_KEY/);
    expect(() => new HueAdapter({ id: "h", host: "https://192.0.2.1/x", appKey: KEY })).toThrow(/bare/);
  });

  it("verifies TLS by default: self-signed bridge rejected unless pinned or explicitly allowed", async () => {
    reset();
    await expect(new HueAdapter({ id: "h", host, appKey: KEY }).poll()).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it("accepts a self-signed bridge when its certificate is pinned (ca)", async () => {
    reset();
    const m = await metrics(new HueAdapter({ id: "h", host, appKey: KEY, ca: cert }));
    expect(m["hue.lights.total"]).toBe(4);
  });

  it("reports per-room on counts, brightness average of lit lights, and unreachable lights", async () => {
    reset();
    const m = await metrics(mk());
    expect(m["hue.lights.total"]).toBe(4);
    expect(m["hue.lights.on"]).toBe(2);              // l1,l2 on+reachable; l3 off; l4 on but unreachable
    expect(m["hue.lights.unreachable"]).toBe(1);
    expect(m["hue.room.Living-Room.lights_total"]).toBe(3);
    expect(m["hue.room.Living-Room.lights_on"]).toBe(2);
    expect(m["hue.room.Living-Room.brightness_avg"]).toBe(60);
    expect(m["hue.room.Living-Room.lights_unreachable"]).toBe(0);
    expect(m["hue.room.Porch-Area.lights_on"]).toBe(0);
    expect(m["hue.room.Porch-Area.lights_unreachable"]).toBe(1);
    expect(m["hue.room.Porch-Area.brightness_avg"]).toBe(0);
    expect(m["hue.zone.Downstairs.lights_on"]).toBe(2);
    expect(m["hue.light.Desk-Lamp.reachable"]).toBe(true);
    expect(m["hue.light.Porch.reachable"]).toBe(false);
  });

  it("reports sensor temperature and motion, and battery levels for every battery device", async () => {
    reset();
    const m = await metrics(mk());
    expect(m["hue.sensor.Hall-Sensor.temperature_c"]).toBe(21.5);
    expect(m["hue.sensor.Hall-Sensor.motion"]).toBe(false);
    expect(m["hue.device.Hall-Sensor.battery_pct"]).toBe(88);
    expect(m["hue.device.Dimmer-Switch.battery_pct"]).toBe(12);
  });

  it("understands the newer motion_report / temperature_report shapes", async () => {
    reset();
    data.motion = [{ id: "m1", owner: ref("dev-s1", "device"), motion: { motion_report: { changed: "x", motion: true } } }];
    data.temperature = [{ id: "t1", owner: ref("dev-s1", "device"), temperature: { temperature_report: { changed: "x", temperature: 19 } } }];
    const m = await metrics(mk());
    expect(m["hue.sensor.Hall-Sensor.motion"]).toBe(true);
    expect(m["hue.sensor.Hall-Sensor.temperature_c"]).toBe(19);
  });

  it("is strictly read-only: GET only, key only in the header, never emitted", async () => {
    reset();
    const rs = await mk().poll();
    expect(calls.length).toBeGreaterThanOrEqual(8);
    expect(new Set(calls.map((c) => c.method))).toEqual(new Set(["GET"]));
    expect(calls.every((c) => c.key === KEY && !c.url.includes(KEY))).toBe(true);
    expect(JSON.stringify(rs)).not.toContain(KEY);
  });

  it("a wrong key gives a clear error that echoes neither key nor address", async () => {
    reset();
    const err = (await mk({ appKey: "wrong-key-value-xyz" }).poll().catch((e: Error) => e)) as Error;
    expect(err.message).toMatch(/rejected the application key/);
    expect(err.message).not.toContain("wrong-key-value-xyz"); expect(err.message).not.toContain("127.0.0.1");
  });

  it("an unreachable bridge errors without leaking the address", async () => {
    const err = (await new HueAdapter({ id: "h", host: "127.0.0.1:1", appKey: KEY, insecureTls: true }).poll().catch((e: Error) => e)) as Error;
    expect(err.message).toMatch(/unreachable/); expect(err.message).not.toContain("127.0.0.1");
  });

  it("bounds the response body", async () => {
    reset();
    data.light = Array.from({ length: 200 }, (_, i) => ({ id: `x${i}`, metadata: { name: "n".repeat(100) }, on: { on: true } }));
    await expect(mk({ maxBodyBytes: 4096 }).poll()).rejects.toThrow(/too large/);
  });

  it("disambiguates duplicate names deterministically", async () => {
    reset();
    data.room = [{ id: "aaaa1111", metadata: { name: "Den" }, children: [ref("dev-l1", "device")], services: [] }, { id: "bbbb2222", metadata: { name: "Den" }, children: [ref("dev-l2", "device")], services: [] }];
    const keys = Object.keys(await metrics(mk())).filter((k) => k.endsWith(".lights_total"));
    expect(keys).toContain("hue.room.Den-aaaa.lights_total"); expect(keys).toContain("hue.room.Den-bbbb.lights_total");
  });
});

describe("HueAdapter subscribe (SSE)", () => {
  it("emits only changed readings after a light turns off, and tracks motion", async () => {
    reset(); const a = mk(); const got: Reading[] = [];
    const stop = a.subscribe((r) => got.push(r));
    try {
      await until(() => streams.size === 1 && got.length > 10);
      const initial = got.length; expect(got.some((r) => r.metric === "hue.room.Living-Room.lights_on" && r.value === 2)).toBe(true);
      push([upd("l1", "light", { on: { on: false } })]);
      await until(() => got.some((r) => r.metric === "hue.room.Living-Room.lights_on" && r.value === 1));
      const fresh = got.slice(initial).map((r) => r.metric);
      expect(fresh).toContain("hue.lights.on"); expect(fresh).not.toContain("hue.sensor.Hall-Sensor.temperature_c");
      push([upd("m1", "motion", { motion: { motion: true, motion_valid: true } }), upd("p2", "device_power", { power_state: { battery_level: 9 } })]);
      await until(() => got.some((r) => r.metric === "hue.sensor.Hall-Sensor.motion" && r.value === true) && got.some((r) => r.metric === "hue.device.Dimmer-Switch.battery_pct" && r.value === 9));
    } finally { stop(); }
  });

  it("handles delete events and ignores garbage / unknown frames", async () => {
    reset(); const a = mk(); const got: Reading[] = [];
    const stop = a.subscribe((r) => got.push(r));
    try {
      await until(() => streams.size === 1 && got.length > 10);
      for (const s of streams) s.write("data: not json\n\n");
      push([{ type: "update", id: "e", data: [{ id: "sc1", type: "scene", status: {} }] }]);
      push([{ type: "delete", id: "e", data: [{ id: "l3", type: "light" }] }]);
      await until(() => got.some((r) => r.metric === "hue.lights.total" && r.value === 3));
    } finally { stop(); }
  });

  it("reconnects with backoff after the stream drops, resyncing state", async () => {
    await until(() => streams.size === 0); reset(); const a = mk(); const got: Reading[] = [];
    const stop = a.subscribe((r) => got.push(r));
    try {
      await until(() => streams.size === 1);
      data.light![1]!.on.on = false;                  // change while disconnected
      for (const s of [...streams]) s.destroy();
      await until(() => streamConnects >= 2 && streams.size === 1);
      await until(() => got.some((r) => r.metric === "hue.room.Living-Room.lights_on" && r.value === 1));
    } finally { stop(); }
  });

  it("keeps retrying while the bridge is down and unsubscribe stops it", async () => {
    reset(); const a = new HueAdapter({ id: "h", host: "127.0.0.1:1", appKey: KEY, insecureTls: true, reconnectBaseMs: 10, reconnectMaxMs: 20 });
    const stop = a.subscribe(() => undefined);
    await new Promise((r) => setTimeout(r, 120)); stop();
    await a.close();
  });

  it("unsubscribe closes the stream", async () => {
    reset(); const a = mk(); const stop = a.subscribe(() => undefined);
    await until(() => streams.size === 1); stop();
    await until(() => streams.size === 0);
    const n = streamConnects; await new Promise((r) => setTimeout(r, 150)); expect(streamConnects).toBe(n);
  });
});
