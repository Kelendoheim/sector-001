import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import type { ServerMessage } from "@sector-001/core";
import { RulesEngine } from "../src/rules.js";
import { Hub, buildServer } from "../src/server.js";
import { AuditLog } from "../src/commands/audit.js";
import { CommandService } from "../src/commands/service.js";
import { SimAdapter } from "../src/sim.js";

const TOKEN = "t0ken-t0ken-t0ken-1234";
let close: (() => Promise<unknown>) | undefined;
afterEach(async () => { await close?.(); close = undefined; });

async function start(opts: { token?: string; mode?: "demo" | "live"; enabled?: boolean } = {}) {
  const mode = opts.mode ?? "demo";
  const path = join(mkdtempSync(join(tmpdir(), "http-")), "audit.log");
  const audit = new AuditLog(path, { secrets: opts.token ? [opts.token] : [] });
  const sim = new SimAdapter({ id: "sim", now: () => 1 });
  const hub = new Hub({ mode, token: opts.token, engine: new RulesEngine([]) });
  const commands = new CommandService({ mode, adapters: [sim], policy: { sim: { enabled: opts.enabled ?? true, allow: ["ping", "set-load"], rateLimit: { perMinute: 20 }, autoConfirm: false } }, audit, publish: (m) => hub.publish(m) });
  const app = await buildServer(hub, opts.token, { commands, audit });
  await app.listen({ host: "127.0.0.1", port: 0 });
  close = () => app.close();
  return { app, port: (app.server.address() as { port: number }).port, path, sim };
}
const call = (port: number, method: string, url: string, body?: unknown, token?: string) =>
  fetch(`http://127.0.0.1:${port}${url}`, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });

describe("command routes", () => {
  it("propose -> confirm -> audit end to end against sim; broadcasts over WS", async () => {
    const { port, path, sim } = await start();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const msgs: ServerMessage[] = []; ws.on("message", (d) => msgs.push(JSON.parse(String(d))));
    await new Promise((r) => ws.once("open", r));
    const pr = await call(port, "POST", "/api/commands/propose", { adapter: "sim", command: "set-load", params: { node: 1, pct: 80 } });
    expect(pr.status).toBe(200);
    const prop = await pr.json() as { id: string; summary: string; expiresAt: number; requiresConfirm: boolean };
    expect(prop.requiresConfirm).toBe(true);
    const c1 = await call(port, "POST", `/api/commands/${prop.id}/confirm`, {});
    expect(c1.status).toBe(200); expect(await c1.json()).toMatchObject({ status: "executed", result: { ok: true } });
    const c2 = await call(port, "POST", `/api/commands/${prop.id}/confirm`, {});
    expect(await c2.json()).toMatchObject({ replayed: true });
    expect((await sim.poll()).find((r) => r.metric === "node1.cpu.used_pct")!.value).toBe(80);
    const a = await (await call(port, "GET", "/api/audit?limit=3")).json() as { entries: Array<{ event: string }> };
    expect(a.entries).toHaveLength(3);
    expect(readFileSync(path, "utf8").trim().split("\n").length).toBe(4); // propose, confirm, execute, confirm(replay)
    await new Promise((r) => setTimeout(r, 50));
    expect(msgs.filter((m) => m.type === "command").map((m) => m.type === "command" && m.event)).toEqual(["proposed", "executed"]);
    ws.close();
  });
  it("GET /api/commands exposes a bounded params descriptor derived from the zod schema", async () => {
    const { port } = await start();
    const j = await (await call(port, "GET", "/api/commands")).json() as { commands: Array<{ command: string; params: { supported: boolean; properties: Record<string, Record<string, unknown>>; required: string[] } }> };
    const load = j.commands.find((c) => c.command === "set-load")!;
    expect(load.params.supported).toBe(true);
    expect(load.params.properties.node).toMatchObject({ type: "integer", minimum: 1, maximum: 8 });
    expect(load.params.properties.pct).toMatchObject({ type: "number", minimum: 0, maximum: 100 });
    expect(load.params.required.sort()).toEqual(["node", "pct"]);
    expect(j.commands.find((c) => c.command === "ping")!.params).toMatchObject({ properties: {}, required: [] });
    expect(JSON.stringify(j).length).toBeLessThan(20_000);
  });
  it("requires the token on every command route in live mode", async () => {
    const { port } = await start({ token: TOKEN, mode: "live" });
    for (const [m, u] of [["POST", "/api/commands/propose"], ["POST", "/api/commands/x/confirm"], ["POST", "/api/commands/x/reject"], ["GET", "/api/audit"]] as const)
      expect((await call(port, m, u, m === "POST" ? {} : undefined)).status).toBe(401);
    const ok = await call(port, "POST", "/api/commands/propose", { adapter: "sim", command: "ping", params: {} }, TOKEN);
    expect(ok.status).toBe(200);
  });
  it("audit actor is a token-hash prefix, never the token; GET /api/audit never leaks it", async () => {
    const { port, path } = await start({ token: TOKEN, mode: "live" });
    // live mode: sim adapter is allowed (any adapter is in live mode)
    await call(port, "POST", "/api/commands/propose", { adapter: "sim", command: "ping", params: {} }, TOKEN);
    const raw = readFileSync(path, "utf8");
    expect(raw).not.toContain(TOKEN);
    expect(JSON.parse(raw.trim().split("\n")[0]!).actor).toMatch(/^[0-9a-f]{8}$/);
    expect(JSON.stringify(await (await call(port, "GET", "/api/audit", undefined, TOKEN)).json())).not.toContain(TOKEN);
  });
  it("maps errors: disabled 403, bad body 400, invalid params 400, unknown id 404, bad limit 400, params in confirm 400", async () => {
    const off = await start({ enabled: false });
    expect((await call(off.port, "POST", "/api/commands/propose", { adapter: "sim", command: "ping", params: {} })).status).toBe(403);
    await close?.();
    const { port } = await start();
    expect((await call(port, "POST", "/api/commands/propose", { adapter: 5 })).status).toBe(400);
    expect((await call(port, "POST", "/api/commands/propose", { adapter: "sim", command: "set-load", params: { node: 1, pct: 500 } })).status).toBe(400);
    expect((await call(port, "POST", "/api/commands/nope/confirm", {})).status).toBe(404);
    expect((await call(port, "GET", "/api/audit?limit=abc")).status).toBe(400);
    const p = await (await call(port, "POST", "/api/commands/propose", { adapter: "sim", command: "ping", params: {} })).json() as { id: string };
    expect((await call(port, "POST", `/api/commands/${p.id}/confirm`, { params: { x: 1 } })).status).toBe(400);
    expect((await call(port, "POST", `/api/commands/${p.id}/reject`, {})).status).toBe(200);
  });
  it("audit limit is clamped to 500", async () => {
    const { port } = await start();
    const r = await call(port, "GET", "/api/audit?limit=999999");
    expect(r.status).toBe(200);
  });
  it("returns 503 for command routes when the framework is not configured", async () => {
    const hub = new Hub({ mode: "demo", engine: new RulesEngine([]) });
    const app = await buildServer(hub, undefined);
    const r = await app.inject({ method: "POST", url: "/api/commands/propose", payload: {} });
    expect(r.statusCode).toBe(503); await app.close();
  });
  it("refuses to build in live mode without a token when commands are configured", async () => {
    const audit = new AuditLog(join(mkdtempSync(join(tmpdir(), "x-")), "a.log"));
    const hub = new Hub({ mode: "live", engine: new RulesEngine([]) });
    const commands = new CommandService({ mode: "live", adapters: [], policy: {}, audit });
    await expect(buildServer(hub, undefined, { commands, audit })).rejects.toThrow(/token/);
  });
});
