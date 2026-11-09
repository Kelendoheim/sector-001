import { afterAll, beforeAll, describe, expect, it } from "vitest";
import https from "node:https";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { UnifiAdapter } from "../src/adapters/unifi.js";

const KEY = "test-api-key-1234567890";
let dir = ""; let cert = ""; let srv: https.Server; let base = "";
const calls: Array<{ method: string; url: string; key: string | undefined }> = [];

let devices: any[] = []; let clients: any[] = []; let sites: any[] = [];
const dev = (id: string, name: string, state: string, extra: object = {}) => ({ id, name, model: "M", state, firmwareUpdatable: false, ...extra });
const page = (all: any[], q: URLSearchParams) => {
  const offset = Number(q.get("offset") ?? 0), limit = Number(q.get("limit") ?? 25);
  const data = all.slice(offset, offset + limit);
  return { offset, limit, count: data.length, totalCount: all.length, data };
};

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "s001-tls-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-subj", "/CN=fake-unifi", "-addext", "subjectAltName=IP:127.0.0.1", "-days", "2"], { stdio: "ignore" });
  cert = readFileSync(join(dir, "c.pem"), "utf8");
  srv = https.createServer({ key: readFileSync(join(dir, "k.pem")), cert }, (req, res) => {
    const u = new URL(req.url ?? "/", "https://x");
    const key = req.headers["x-api-key"] as string | undefined;
    calls.push({ method: req.method ?? "", url: u.pathname, key });
    const send = (code: number, body: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (key !== KEY) return send(401, { message: "Unauthorized" });
    const p = u.pathname.replace("/proxy/network/integration", "");
    if (p === "/v1/info") return send(200, { applicationVersion: "10.6.109" });
    if (p === "/v1/sites") return send(200, page(sites, u.searchParams));
    let m = /^\/v1\/sites\/([^/]+)\/devices$/.exec(p); if (m) return send(200, page(devices, u.searchParams));
    m = /^\/v1\/sites\/([^/]+)\/clients$/.exec(p); if (m) return send(200, page(clients, u.searchParams));
    m = /^\/v1\/sites\/([^/]+)\/devices\/([^/]+)\/statistics\/latest$/.exec(p);
    if (m) return send(200, { cpuUtilizationPct: 12.34, memoryUtilizationPct: 55.5, uptimeSec: 3600, uplink: { rxRateBps: 8_000_000, txRateBps: 2_000_000 } });
    send(404, { message: "nope" });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  base = `https://127.0.0.1:${(srv.address() as AddressInfo).port}`;
});
afterAll(() => { srv.close(); rmSync(dir, { recursive: true, force: true }); });

const reset = () => {
  calls.length = 0;
  sites = [{ id: "site-1", internalReference: "default", name: "Default" }];
  devices = [dev("d1", "Gateway.Main", "ONLINE"), dev("d2", "Office Switch", "ONLINE", { firmwareUpdatable: true }), dev("d3", "Garage AP", "OFFLINE")];
  clients = [
    ...Array.from({ length: 3 }, (_, i) => ({ id: `w${i}`, name: `secret-name-${i}`, type: "WIRED", ipAddress: "10.9.9.9", access: { type: "DEFAULT" } })),
    ...Array.from({ length: 2 }, (_, i) => ({ id: `x${i}`, name: `phone-${i}`, type: "WIRELESS", access: { type: "DEFAULT" } })),
    { id: "g1", name: "guest-1", type: "WIRELESS", access: { type: "GUEST" } },
  ];
};
const mk = (over: object = {}) => new UnifiAdapter({ id: "unifi", baseUrl: base, apiKey: KEY, insecureTls: true, now: () => 7, ...over });
const metrics = async (a: UnifiAdapter) => Object.fromEntries((await a.poll()).map((r) => [r.metric, r.value]));

describe("UnifiAdapter", () => {
  it("refuses plain http (the API key must never travel in clear text)", () => {
    expect(() => new UnifiAdapter({ id: "u", baseUrl: "http://192.0.2.1", apiKey: KEY })).toThrow(/https/);
  });

  it("verifies TLS by default: a self-signed console is rejected unless pinned or explicitly allowed", async () => {
    reset();
    await expect(new UnifiAdapter({ id: "u", baseUrl: base, apiKey: KEY }).poll()).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it("accepts a self-signed console when its certificate is pinned (caFile/ca)", async () => {
    reset();
    const m = await metrics(new UnifiAdapter({ id: "u", baseUrl: base, apiKey: KEY, ca: cert }));
    expect(m["unifi.devices.total"]).toBe(3);
  });

  it("reports device health, firmware-update count, controller version and client counts", async () => {
    reset();
    const m = await metrics(mk());
    expect(m["unifi.devices.total"]).toBe(3);
    expect(m["unifi.devices.online"]).toBe(2);
    expect(m["unifi.devices.offline"]).toBe(1);
    expect(m["unifi.devices.updatable"]).toBe(1);
    expect(m["unifi.controller.version"]).toBe("10.6.109");
    expect(m["unifi.device.Gateway-Main.state"]).toBe("up");
    expect(m["unifi.device.Office-Switch.state"]).toBe("up");
    expect(m["unifi.device.Garage-AP.state"]).toBe("down");
    expect(m["unifi.clients.total"]).toBe(6);
    expect(m["unifi.clients.wired"]).toBe(3);
    expect(m["unifi.clients.wireless"]).toBe(3);
    expect(m["unifi.clients.guest"]).toBe(1);
  });

  it("collects CPU, memory and uplink rates only for online devices", async () => {
    reset();
    const m = await metrics(mk());
    expect(m["unifi.device.Gateway-Main.cpu.used_pct"]).toBe(12.3);
    expect(m["unifi.device.Gateway-Main.memory.used_pct"]).toBe(55.5);
    expect(m["unifi.device.Gateway-Main.uplink.rx_mbps"]).toBe(8);
    expect(m["unifi.device.Gateway-Main.uplink.tx_mbps"]).toBe(2);
    expect(m["unifi.device.Garage-AP.cpu.used_pct"]).toBeUndefined();
  });

  it("never emits client names, IPs or MACs, and never leaks the API key", async () => {
    reset();
    const json = JSON.stringify(await mk().poll());
    expect(json).not.toContain("secret-name"); expect(json).not.toContain("10.9.9.9"); expect(json).not.toContain(KEY);
  });

  it("is strictly read-only: only GET requests, always with the key header", async () => {
    reset(); await mk().poll();
    expect(calls.length).toBeGreaterThan(3);
    expect(new Set(calls.map((c) => c.method))).toEqual(new Set(["GET"]));
    expect(calls.every((c) => c.key === KEY)).toBe(true);
    expect(calls.some((c) => /actions/.test(c.url))).toBe(false);
  });

  it("a wrong key gives a clear error that does not echo the key", async () => {
    reset();
    const err = await mk({ apiKey: "wrong-key-value-xyz" }).poll().catch((e: Error) => e);
    expect((err as Error).message).toMatch(/rejected the API key/);
    expect((err as Error).message).not.toContain("wrong-key-value-xyz");
  });

  it("follows pagination across pages of 200", async () => {
    reset();
    clients = Array.from({ length: 450 }, (_, i) => ({ id: `c${i}`, name: `n${i}`, type: "WIRELESS", access: { type: "DEFAULT" } }));
    const m = await metrics(mk());
    expect(m["unifi.clients.total"]).toBe(450);
    expect(calls.filter((c) => c.url.endsWith("/clients")).length).toBe(3);
  });

  it("disambiguates duplicate device names deterministically", async () => {
    reset();
    devices = [dev("aaaa1111", "Switch", "ONLINE"), dev("bbbb2222", "Switch", "ONLINE")];
    const names = Object.keys(await metrics(mk())).filter((k) => k.endsWith(".state"));
    expect(new Set(names).size).toBe(2);
    expect(names).toContain("unifi.device.Switch-aaaa.state");
    expect(names).toContain("unifi.device.Switch-bbbb.state");
  });

  it("reports a removed device once as gone", async () => {
    reset(); const a = mk(); await a.poll();
    devices = devices.filter((d) => d.id !== "d3");
    expect((await metrics(a))["unifi.device.Garage-AP.state"]).toBe("gone");
    expect((await metrics(a))["unifi.device.Garage-AP.state"]).toBeUndefined();
  });

  it("selects a site by name or internal reference and errors on an unknown one", async () => {
    reset();
    sites = [{ id: "s-a", internalReference: "default", name: "Home" }, { id: "s-b", internalReference: "cabin", name: "Cabin" }];
    await mk({ site: "Cabin" }).poll();
    expect(calls.some((c) => c.url.includes("/sites/s-b/devices"))).toBe(true);
    await expect(mk({ site: "nope" }).poll()).rejects.toThrow(/site "nope" not found/);
  });

  it("turns an untrusted-certificate failure into an actionable message", async () => {
    reset();
    const err = await new UnifiAdapter({ id: "u", baseUrl: base, apiKey: KEY }).poll().catch((e: Error) => e);
    expect((err as Error).message).toMatch(/certificate is not trusted.*pin-cert/s);
  });

  describe("pinned certificate whose name does not match the IP (typical UniFi: CN=unifi.local)", () => {
    const mkCert = (cn: string) => {
      const d = mkdtempSync(join(tmpdir(), "s001-nosan-"));
      execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(d, "k.pem"), "-out", join(d, "c.pem"), "-subj", `/CN=${cn}`, "-days", "2"], { stdio: "ignore" });
      return { key: readFileSync(join(d, "k.pem")), cert: readFileSync(join(d, "c.pem"), "utf8") };
    };
    const serve = async (c: { key: Buffer; cert: string }) => {
      const s2 = https.createServer({ key: c.key, cert: c.cert }, (_q, r) => { r.writeHead(200, { "content-type": "application/json" }); r.end(JSON.stringify({ count: 0, totalCount: 0, offset: 0, limit: 200, data: [{ id: "s", name: "Default" }], applicationVersion: "1" })); });
      await new Promise<void>((r) => s2.listen(0, "127.0.0.1", r));
      return { s2, url: `https://127.0.0.1:${(s2.address() as AddressInfo).port}` };
    };
    it("accepts the exact pinned certificate even though its name is not the IP", async () => {
      const c = mkCert("unifi.local"); const { s2, url } = await serve(c);
      try { await expect(new UnifiAdapter({ id: "u", baseUrl: url, apiKey: KEY, ca: c.cert }).poll()).resolves.toBeDefined(); } finally { s2.close(); }
    });
    it("rejects a different certificate than the pinned one", async () => {
      const served = mkCert("unifi.local"); const pinned = mkCert("unifi.local"); const { s2, url } = await serve(served);
      try { await expect(new UnifiAdapter({ id: "u", baseUrl: url, apiKey: KEY, ca: pinned.cert }).poll()).rejects.toThrow(); } finally { s2.close(); }
    });
  });
});
