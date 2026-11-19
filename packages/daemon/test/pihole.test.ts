import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { PiholeAdapter } from "../src/adapters/pihole.js";
import { GuardedAdapter } from "../src/adapters/breaker.js";

const PW = "fake-app-password-123"; const SID = "fake-sid-abcdef"; const V5TOKEN = "fake-v5-token-0123456789";
let srv: http.Server; let base = "";
const calls: Array<{ method: string; url: string; sid?: string }> = [];
let sidValid = true; let blocking = "enabled"; let authCount = 0; let big = false; let noPassword = false;

const summary = () => ({
  queries: { total: 12345, blocked: 2469, percent_blocked: 20.0012, unique_domains: 999, forwarded: 5, cached: 6 },
  clients: { active: 7, total: 12 },
  gravity: { domains_being_blocked: 987654, last_update: 1 },
  clientsPrivate: [{ name: "secret-laptop", ip: "10.9.9.9" }],
});

beforeAll(async () => {
  srv = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const sid = req.headers["sid"] as string | undefined;
    calls.push({ method: req.method ?? "", url: u.pathname + u.search, sid });
    const send = (code: number, body: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(typeof body === "string" ? body : JSON.stringify(body)); };
    if (u.pathname === "/api/auth" && req.method === "POST") {
      let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
        authCount++;
        const ok = (JSON.parse(b || "{}") as { password?: string }).password === PW;
        if (!ok) return send(401, { session: { valid: false, sid: null, message: "password incorrect" } });
        sidValid = true; send(200, { session: { valid: true, sid: SID, validity: 1800 } });
      }); return;
    }
    if (u.pathname === "/api/auth" && req.method === "DELETE") { sidValid = false; res.writeHead(204); return void res.end(); }
    if (u.pathname.startsWith("/api/")) {
      if (!noPassword && !(sidValid && sid === SID)) return send(401, { error: { key: "unauthorized" } });
      if (u.pathname === "/api/stats/summary") return send(200, big ? "x".repeat(2_000_000) : summary());
      if (u.pathname === "/api/dns/blocking") return send(200, { blocking, timer: null });
    }
    if (u.pathname === "/admin/api.php") {
      if (u.searchParams.get("auth") !== V5TOKEN) return send(200, []);
      return send(200, { dns_queries_today: 500, ads_blocked_today: 100, ads_percentage_today: 20, domains_being_blocked: 4242, status: "disabled", unique_clients: 3, clients_ever_seen: 9 });
    }
    send(404, {});
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
});
afterAll(() => { srv.close(); });
beforeEach(() => { calls.length = 0; sidValid = true; blocking = "enabled"; authCount = 0; big = false; noPassword = false; });

const mk = (over: object = {}) => new PiholeAdapter({ id: "pihole", baseUrl: base, password: PW, now: () => 5, ...over });
const metrics = async (a: PiholeAdapter) => Object.fromEntries((await a.poll()).map((r) => [r.metric, r.value]));

describe("PiholeAdapter (v6)", () => {
  it("emits queries, blocked %, blocking state, gravity count and clients", async () => {
    const m = await metrics(mk());
    expect(m["pihole.queries_today"]).toBe(12345);
    expect(m["pihole.blocked_today"]).toBe(2469);
    expect(m["pihole.blocked_pct"]).toBe(20);
    expect(m["pihole.blocking"]).toBe(true);
    expect(m["pihole.gravity_domains"]).toBe(987654);
    expect(m["pihole.clients.active"]).toBe(7);
    expect(m["pihole.clients.total"]).toBe(12);
  });
  it("reports blocking=false when disabled", async () => {
    blocking = "disabled";
    expect((await metrics(mk()))["pihole.blocking"]).toBe(false);
  });
  it("authenticates once, sends the sid header, and reuses the session across polls", async () => {
    const a = mk(); await a.poll(); await a.poll();
    expect(authCount).toBe(1);
    expect(calls.filter((c) => c.url.startsWith("/api/stats") || c.url.startsWith("/api/dns")).every((c) => c.sid === SID)).toBe(true);
  });
  it("re-authenticates once when the session has expired", async () => {
    const a = mk(); await a.poll();
    sidValid = false;
    const m = await metrics(a);
    expect(authCount).toBe(2);
    expect(m["pihole.queries_today"]).toBe(12345);
  });
  it("a wrong password gives an actionable error that does not echo it", async () => {
    const err = (await mk({ password: "wrong-password-xyz" }).poll().catch((e: Error) => e)) as Error;
    expect(err.message).toMatch(/rejected the password/);
    expect(err.message).not.toContain("wrong-password-xyz");
  });
  it("works without a password when the Pi-hole has none (no auth call)", async () => {
    noPassword = true;
    const m = await metrics(mk({ password: undefined }));
    expect(m["pihole.queries_today"]).toBe(12345);
    expect(authCount).toBe(0);
  });
  it("only reads: GET stats, plus POST/DELETE on /api/auth for the session itself", async () => {
    const a = mk(); await a.poll(); await a.close();
    for (const c of calls) {
      if (c.method === "GET") continue;
      expect(c.url).toBe("/api/auth"); expect(["POST", "DELETE"]).toContain(c.method);
    }
    expect(calls.some((c) => c.method === "DELETE")).toBe(true); // session released on close
  });
  it("never emits client names/IPs, the password or the sid", async () => {
    const json = JSON.stringify(await mk().poll());
    for (const s of ["secret-laptop", "10.9.9.9", PW, SID]) expect(json).not.toContain(s);
  });
  it("bounds response bodies", async () => {
    big = true;
    await expect(mk().poll()).rejects.toThrow(/too large/);
  });
  it("fails with an error when the host is unreachable", async () => {
    await expect(mk({ baseUrl: "http://127.0.0.1:1" }).poll()).rejects.toThrow();
  });
  it("guarded: adapter.up=false and no raw error text when failing", async () => {
    const rs = await new GuardedAdapter(mk({ password: "bad-password-xyz" })).poll();
    expect(rs).toEqual([expect.objectContaining({ metric: "adapter.up", value: false })]);
    expect(JSON.stringify(rs)).not.toContain("bad-password");
  });
});

describe("PiholeAdapter (v5 legacy)", () => {
  it("reads summaryRaw with the auth token and maps to the same metrics", async () => {
    const m = await metrics(mk({ apiVersion: 5, password: undefined, token: V5TOKEN }));
    expect(m["pihole.queries_today"]).toBe(500);
    expect(m["pihole.blocked_pct"]).toBe(20);
    expect(m["pihole.blocking"]).toBe(false);
    expect(m["pihole.gravity_domains"]).toBe(4242);
    expect(m["pihole.clients.active"]).toBe(3);
    expect(m["pihole.clients.total"]).toBe(9);
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });
  it("a wrong token produces an actionable error without echoing the token", async () => {
    const err = (await mk({ apiVersion: 5, password: undefined, token: "bad-token-123456789" }).poll().catch((e: Error) => e)) as Error;
    expect(err.message).toMatch(/token/);
    expect(err.message).not.toContain("bad-token-123456789");
  });
});
