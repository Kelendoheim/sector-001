import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { SamsungTvAdapter } from "../src/adapters/samsung-tv.js";
import { CastAdapter } from "../src/adapters/cast.js";
import { createAdapter } from "../src/registry.js";

const calls: Array<{ method: string; url: string }> = [];
let mode: "ok" | "eureka404" | "html" | "standby" = "ok";
let srv: http.Server; let port = 0;

const TV = { id: "uuid:abc", name: "[TV] Bedroom", device: { Name: "[TV] Bedroom", ModelName: "QN55LS03", FrameTVSupport: "true", PowerState: "on", WifiMac: "AA:BB:CC:DD:EE:FF", IP: "192.168.7.7", duid: "uuid:serial-9999" } };
const EUREKA = { name: "Kids Hub", device_info: { hotspot_bssid: "FA:8F:CA:00:11:22", mac_address: "AA:BB:CC:00:11:22", ssdp_udn: "uuid-secret-udn", manufacturer: "Google Inc.", model_name: "Google Nest Hub" }, detail: { icon_list: [] }, ip_address: "192.168.7.8", ssid: "HomeWifi" };
const PRIVATE = ["Bedroom", "AA:BB", "FA:8F", "192.168", "uuid", "Kids Hub", "HomeWifi", "serial-9999", "QN55LS03"];

beforeAll(async () => {
  srv = http.createServer((req, res) => {
    calls.push({ method: req.method ?? "", url: req.url ?? "" });
    const send = (c: number, b: string, t = "application/json") => { res.writeHead(c, { "content-type": t }); res.end(b); };
    if (req.url === "/api/v2/") return mode === "html" ? send(200, "<html>router</html>", "text/html") : send(200, JSON.stringify({ ...TV, device: { ...TV.device, PowerState: mode === "standby" ? "standby" : "on" } }));
    if (req.url?.startsWith("/setup/eureka_info")) return mode === "eureka404" ? send(404, "nope") : send(200, JSON.stringify(EUREKA));
    if (req.url === "/") return send(200, "ok", "text/plain");
    send(404, "nope");
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  port = (srv.address() as AddressInfo).port;
});
afterAll(() => { srv.close(); });
const deadPort = async () => { const s = http.createServer(); await new Promise<void>((r) => s.listen(0, "127.0.0.1", r)); const p = (s.address() as AddressInfo).port; await new Promise((r) => s.close(r)); return p; };
const m = (rs: Array<{ metric: string; value: unknown }>) => Object.fromEntries(rs.map((r) => [r.metric, r.value]));

describe("SamsungTvAdapter", () => {
  it("emits online + power + model class, nothing private, GET only", async () => {
    mode = "ok"; calls.length = 0;
    const rs = await new SamsungTvAdapter({ id: "tv", host: "127.0.0.1", port, now: () => 5 }).poll();
    expect(m(rs)).toEqual({ "tv.online": true, "tv.power": "on", "tv.model_class": "frame" });
    expect(JSON.stringify(rs)).not.toMatch(new RegExp(PRIVATE.join("|"), "i"));
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.method === "GET" && c.url === "/api/v2/")).toBe(true);
  });
  it("reports standby", async () => {
    mode = "standby";
    expect(m(await new SamsungTvAdapter({ id: "tv", host: "127.0.0.1", port }).poll())["tv.power"]).toBe("standby");
  });
  it("unreachable TV is off, not an error", async () => {
    const rs = await new SamsungTvAdapter({ id: "tv", host: "127.0.0.1", port: await deadPort(), timeoutMs: 500 }).poll();
    expect(m(rs)).toEqual({ "tv.online": false, "tv.power": "off" });
  });
  it("a host that answers but is not a Samsung TV gives an actionable error without echoing the body", async () => {
    mode = "html";
    await expect(new SamsungTvAdapter({ id: "tv", host: "127.0.0.1", port }).poll()).rejects.toThrow(/not a Samsung.*2016|Tizen/i);
  });
  it("rejects a host with a scheme or path", () => {
    expect(() => new SamsungTvAdapter({ id: "tv", host: "http://10.0.0.5/x" })).toThrow(/bare host/i);
    expect(() => new SamsungTvAdapter({ id: "tv", host: "" })).toThrow(/host/i);
  });
});

describe("CastAdapter", () => {
  const mk = (over: object = {}) => new CastAdapter({ id: "cast", devices: [{ host: "127.0.0.1", port, label: "Living room" }], now: () => 5, ...over });
  it("emits online + generic type keyed by the user's label, nothing private, GET only", async () => {
    mode = "ok"; calls.length = 0;
    const rs = await mk().poll();
    expect(m(rs)).toEqual({ "cast.Living-room.online": true, "cast.Living-room.type": "hub" });
    expect(JSON.stringify(rs)).not.toMatch(new RegExp(PRIVATE.filter((p) => p !== "Bedroom").join("|"), "i"));
    expect(calls.every((c) => c.method === "GET")).toBe(true);
    expect(calls[0]!.url).toBe("/setup/eureka_info?params=name,device_info,detail");
  });
  it("falls back to GET / when eureka_info is unavailable", async () => {
    mode = "eureka404";
    expect(m(await mk().poll())).toEqual({ "cast.Living-room.online": true, "cast.Living-room.type": "chromecast" });
  });
  it("an unreachable device is offline and others still report", async () => {
    mode = "ok";
    const rs = await mk({ devices: [{ host: "127.0.0.1", port: await deadPort(), label: "Den" }, { host: "127.0.0.1", port, label: "Living room" }], timeoutMs: 500 }).poll();
    expect(m(rs)).toMatchObject({ "cast.Den.online": false, "cast.Living-room.online": true });
  });
  it("duplicate labels stay unique", async () => {
    mode = "ok";
    const rs = await mk({ devices: [{ host: "127.0.0.1", port, label: "TV" }, { host: "127.0.0.1", port, label: "TV" }] }).poll();
    expect(rs.filter((r) => r.metric.endsWith(".online")).map((r) => r.metric)).toEqual(["cast.TV.online", "cast.TV-2.online"]);
  });
  it("gives an actionable error with no devices configured", () => {
    expect(() => new CastAdapter({ id: "cast", devices: [] })).toThrow(/devices:.*host.*label/i);
  });
});

describe("registry", () => {
  it("builds both kinds from config", () => {
    expect(createAdapter({ id: "tv", kind: "samsung-tv", intervalMs: 5000, host: "192.168.1.60" }).kind).toBe("samsung-tv");
    expect(createAdapter({ id: "cast", kind: "cast", intervalMs: 5000, devices: [{ host: "192.168.1.50", label: "Living room" }] }).kind).toBe("cast");
  });
  it("rejects malformed devices", () => {
    expect(() => createAdapter({ id: "cast", kind: "cast", intervalMs: 5000, devices: "nope" })).toThrow(/devices/);
  });
});
