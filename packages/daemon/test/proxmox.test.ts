import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import https from "node:https";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { ProxmoxAdapter } from "../src/adapters/proxmox.js";
import { GuardedAdapter } from "../src/adapters/breaker.js";

const TOKEN_ID = "monitor@pve!sector"; const SECRET = "00000000-fake-secret-0000";
const AUTH = `PVEAPIToken=${TOKEN_ID}=${SECRET}`;
let dir = ""; let cert = ""; let srv: https.Server; let base = "";
const calls: Array<{ method: string; url: string; auth?: string }> = [];
let nodes: any[] = []; let guests: any[] = []; let storages: any[] = []; let statusFail = false;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "s001-pve-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-subj", "/CN=fake-pve", "-addext", "subjectAltName=IP:127.0.0.1", "-days", "2"], { stdio: "ignore" });
  cert = readFileSync(join(dir, "c.pem"), "utf8");
  srv = https.createServer({ key: readFileSync(join(dir, "k.pem")), cert }, (req, res) => {
    const u = new URL(req.url ?? "/", "https://x");
    const auth = req.headers["authorization"] as string | undefined;
    calls.push({ method: req.method ?? "", url: u.pathname + u.search, auth });
    const send = (code: number, data: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify({ data })); };
    if (auth !== AUTH) return send(401, null);
    const p = u.pathname.replace("/api2/json", "");
    if (p === "/nodes") return send(200, nodes);
    const m = /^\/nodes\/([^/]+)\/status$/.exec(p);
    if (m) {
      if (statusFail) return send(500, null);
      return send(200, { cpu: 0.1234, memory: { used: 4 * 2 ** 30, total: 16 * 2 ** 30 }, uptime: 86400, loadavg: ["0.1", "0.2", "0.3"] });
    }
    if (p === "/cluster/resources") {
      const t = u.searchParams.get("type");
      if (t === "vm") return send(200, guests);
      if (t === "storage") return send(200, storages);
    }
    send(404, null);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  base = `https://127.0.0.1:${(srv.address() as AddressInfo).port}`;
});
afterAll(() => { srv.close(); rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => {
  calls.length = 0; statusFail = false;
  nodes = [
    { node: "pve1", status: "online", cpu: 0.05, maxcpu: 8, mem: 1, maxmem: 2, uptime: 10 },
    { node: "pve2", status: "offline" },
  ];
  guests = [
    { id: "qemu/100", type: "qemu", vmid: 100, name: "web server", node: "pve1", status: "running" },
    { id: "lxc/101", type: "lxc", vmid: 101, name: "dns", node: "pve1", status: "running" },
    { id: "lxc/102", type: "lxc", vmid: 102, name: "scratch", node: "pve1", status: "stopped" },
    { id: "qemu/900", type: "qemu", vmid: 900, name: "tmpl", node: "pve1", status: "stopped", template: 1 },
  ];
  storages = [
    { id: "storage/pve1/local", type: "storage", storage: "local", node: "pve1", disk: 50 * 2 ** 30, maxdisk: 100 * 2 ** 30, status: "available" },
    { id: "storage/pve1/tank", type: "storage", storage: "tank", node: "pve1", disk: 95, maxdisk: 100, status: "available" },
  ];
});
const mk = (over: object = {}) => new ProxmoxAdapter({ id: "pve", baseUrl: base, tokenId: TOKEN_ID, tokenSecret: SECRET, insecureTls: true, now: () => 9, ...over });
const metrics = async (a: ProxmoxAdapter) => Object.fromEntries((await a.poll()).map((r) => [r.metric, r.value]));

describe("ProxmoxAdapter", () => {
  it("refuses plain http and bad credentials", () => {
    expect(() => new ProxmoxAdapter({ id: "p", baseUrl: "http://192.0.2.1:8006", tokenId: TOKEN_ID, tokenSecret: SECRET })).toThrow(/https/);
    expect(() => new ProxmoxAdapter({ id: "p", baseUrl: base, tokenId: TOKEN_ID, tokenSecret: "" })).toThrow(/secret/i);
    expect(() => new ProxmoxAdapter({ id: "p", baseUrl: base, tokenId: "not-a-token-id", tokenSecret: SECRET })).toThrow(/USER@REALM!TOKENID/);
  });
  it("verifies TLS by default; a pinned cert (ca) is accepted", async () => {
    await expect(new ProxmoxAdapter({ id: "p", baseUrl: base, tokenId: TOKEN_ID, tokenSecret: SECRET }).poll()).rejects.toThrow(/not trusted/);
    expect(calls).toHaveLength(0);
    const m = await metrics(new ProxmoxAdapter({ id: "p", baseUrl: base, tokenId: TOKEN_ID, tokenSecret: SECRET, ca: cert }));
    expect(m["proxmox.nodes.online"]).toBe(1);
  });
  it("emits node state, cpu, memory and uptime (from /nodes/{node}/status when online)", async () => {
    const m = await metrics(mk());
    expect(m["proxmox.node.pve1.state"]).toBe("up");
    expect(m["proxmox.node.pve1.cpu.used_pct"]).toBe(12.3);
    expect(m["proxmox.node.pve1.memory.used_pct"]).toBe(25);
    expect(m["proxmox.node.pve1.uptime_s"]).toBe(86400);
    expect(m["proxmox.node.pve2.state"]).toBe("down");
    expect(m["proxmox.node.pve2.cpu.used_pct"]).toBeUndefined();
    expect(m["proxmox.nodes.online"]).toBe(1); expect(m["proxmox.nodes.offline"]).toBe(1);
  });
  it("falls back to the /nodes figures when a node status call fails", async () => {
    statusFail = true;
    const m = await metrics(mk());
    expect(m["proxmox.node.pve1.cpu.used_pct"]).toBe(5);
    expect(m["proxmox.node.pve1.memory.used_pct"]).toBe(50);
  });
  it("counts running/stopped guests (templates excluded) and reports per-guest state", async () => {
    const m = await metrics(mk());
    expect(m["proxmox.guests.running"]).toBe(2);
    expect(m["proxmox.guests.stopped"]).toBe(1);
    expect(m["proxmox.guest.web-server.state"]).toBe("running");
    expect(m["proxmox.guest.dns.state"]).toBe("running");
    expect(m["proxmox.guest.scratch.state"]).toBe("stopped");
    expect(m["proxmox.guest.tmpl.state"]).toBeUndefined();
  });
  it("disambiguates duplicate guest names with the vmid, and reports vanished guests as gone", async () => {
    guests.push({ id: "lxc/103", type: "lxc", vmid: 103, name: "dns", node: "pve1", status: "stopped" });
    const a = mk();
    const m = await metrics(a);
    expect(m["proxmox.guest.dns-101.state"]).toBe("running");
    expect(m["proxmox.guest.dns-103.state"]).toBe("stopped");
    guests = guests.filter((g) => g.vmid !== 102);
    expect((await metrics(a))["proxmox.guest.scratch.state"]).toBe("gone");
  });
  it("reports storage used % and skips storages with no size", async () => {
    storages.push({ id: "storage/pve1/iso", type: "storage", storage: "iso", node: "pve1", status: "unknown" });
    const m = await metrics(mk());
    expect(m["proxmox.storage.local.used_pct"]).toBe(50);
    expect(m["proxmox.storage.tank.used_pct"]).toBe(95);
    expect(m["proxmox.storage.iso.used_pct"]).toBeUndefined();
  });
  it("is strictly read-only: GET only, always with the token header, no control paths", async () => {
    await mk().poll();
    expect(calls.length).toBeGreaterThan(3);
    expect(new Set(calls.map((c) => c.method))).toEqual(new Set(["GET"]));
    expect(calls.every((c) => c.auth === AUTH)).toBe(true);
    expect(calls.some((c) => /status\/(start|stop|reset)|vncproxy|termproxy|\/ticket/.test(c.url))).toBe(false);
  });
  it("never leaks the token secret and a bad token gives an actionable error", async () => {
    expect(JSON.stringify(await mk().poll())).not.toContain(SECRET);
    const err = (await mk({ tokenSecret: "wrong-secret-value-1" }).poll().catch((e: Error) => e)) as Error;
    expect(err.message).toMatch(/rejected the API token/);
    expect(err.message).not.toContain("wrong-secret-value-1");
  });
  it("guarded: adapter.up=false without raw error text on failure", async () => {
    const rs = await new GuardedAdapter(mk({ tokenSecret: "wrong-secret-value-1" })).poll();
    expect(rs).toEqual([expect.objectContaining({ metric: "adapter.up", value: false })]);
  });
});
