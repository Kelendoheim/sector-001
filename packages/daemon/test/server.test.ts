import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { ServerMessage } from "@sector-001/core";
import { RulesEngine } from "../src/rules.js";
import { Hub, buildServer } from "../src/server.js";
import { DEFAULT_RULES } from "../src/default-rules.js";

let close: (() => Promise<unknown>) | undefined;
afterEach(async () => { await close?.(); close = undefined; });

async function start(token?: string) {
  const hub = new Hub({ mode: token ? "live" : "demo", token, engine: new RulesEngine(DEFAULT_RULES) });
  const app = await buildServer(hub, token);
  await app.listen({ host: "127.0.0.1", port: 0 });
  close = () => app.close();
  const port = (app.server.address() as { port: number }).port;
  return { hub, port };
}
const next = (ws: WebSocket) => new Promise<ServerMessage>((res) => ws.once("message", (d) => res(JSON.parse(String(d)))));

describe("server", () => {
  it("serves hello, a snapshot, then live readings and alerts over the WebSocket", async () => {
    const { hub, port } = await start();
    hub.ingest({ source: "sim", metric: "node2.memory.used_pct", value: 40, unit: "%", at: 1 });
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const msgs: ServerMessage[] = [];
    ws.on("message", (d) => msgs.push(JSON.parse(String(d))));
    await new Promise((r) => ws.once("open", r));
    await new Promise((r) => setTimeout(r, 50));
    expect(msgs[0]).toMatchObject({ type: "hello", mode: "demo" });
    expect(msgs[1]).toMatchObject({ type: "snapshot" });
    hub.ingest({ source: "sim", metric: "node2.memory.used_pct", value: 97, unit: "%", at: 2 });
    await new Promise((r) => setTimeout(r, 50));
    expect(msgs.some((m) => m.type === "reading")).toBe(true);
    const alert = msgs.find((m) => m.type === "alert");
    expect(alert).toMatchObject({ alert: { severity: "critical", state: "firing" } });
    expect((alert as { alert: { message: string } }).alert.message).toContain("hull breach");
    ws.close();
  });

  it("rejects missing or wrong tokens and accepts the right one (live mode)", async () => {
    const tok = "x".repeat(24);
    const { port } = await start(tok);
    expect((await fetch(`http://127.0.0.1:${port}/api/snapshot`)).status).toBe(401);
    expect((await fetch(`http://127.0.0.1:${port}/api/snapshot`, { headers: { authorization: "Bearer nope" } })).status).toBe(401);
    expect((await fetch(`http://127.0.0.1:${port}/api/snapshot`, { headers: { authorization: `Bearer ${tok}` } })).status).toBe(200);
    expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
    const bad = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const code = await new Promise<number>((res) => { bad.on("unexpected-response", (_q, r) => res(r.statusCode ?? 0)); bad.on("error", () => {}); });
    expect(code).toBe(401);
  });
});
