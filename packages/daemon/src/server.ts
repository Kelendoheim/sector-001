import Fastify, { type FastifyInstance } from "fastify";
import websocket from "@fastify/websocket";
import { timingSafeEqual } from "node:crypto";
import type { AlertEvent, Reading, ServerMessage } from "@sector-001/core";
import { RulesEngine } from "./rules.js";

export interface HubOptions { mode: "demo" | "live"; token?: string; engine: RulesEngine; version?: string; maxAlerts?: number }

/** Holds the latest reading per (source, metric) and the recent alerts; fans out to sockets. */
export class Hub {
  readonly latest = new Map<string, Reading>();
  readonly alerts: AlertEvent[] = [];
  private readonly clients = new Set<(m: ServerMessage) => void>();
  constructor(private readonly o: HubOptions) {}
  ingest(r: Reading): void {
    this.latest.set(`${r.source}|${r.metric}`, r);
    this.broadcast({ type: "reading", reading: r });
    for (const a of this.o.engine.evaluate(r)) {
      this.alerts.push(a);
      if (this.alerts.length > (this.o.maxAlerts ?? 200)) this.alerts.shift();
      this.broadcast({ type: "alert", alert: a });
    }
  }
  snapshot(): ServerMessage {
    return { type: "snapshot", readings: [...this.latest.values()], alerts: this.alerts.slice(-50) };
  }
  hello(): ServerMessage { return { type: "hello", version: this.o.version ?? "0.1.0", mode: this.o.mode }; }
  attach(send: (m: ServerMessage) => void): () => void { this.clients.add(send); return () => this.clients.delete(send); }
  private broadcast(m: ServerMessage): void { for (const c of this.clients) c(m); }
}

function tokenOk(expected: string | undefined, given: string | undefined): boolean {
  if (!expected) return true; // demo mode only; config validation forces a token in live mode
  if (!given) return false;
  const a = Buffer.from(expected); const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function buildServer(hub: Hub, token: string | undefined): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(websocket, { options: { maxPayload: 1024 } });

  app.addHook("onRequest", async (req, reply) => {
    if (req.url === "/healthz") return;
    const bearer = req.headers.authorization?.replace(/^Bearer /, "");
    const q = new URL(req.url, "http://x").searchParams.get("token") ?? undefined;
    if (!tokenOk(token, bearer ?? q)) return reply.code(401).send({ error: "unauthorized" });
  });

  app.get("/healthz", async () => ({ ok: true }));
  app.get("/api/snapshot", async () => hub.snapshot());
  app.get("/ws", { websocket: true }, (socket) => {
    const send = (m: ServerMessage) => { if (socket.readyState === 1) socket.send(JSON.stringify(m)); };
    send(hub.hello()); send(hub.snapshot());
    const detach = hub.attach(send);
    socket.on("close", detach);
    socket.on("error", detach);
  });
  return app;
}
