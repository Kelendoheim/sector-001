import Fastify, { type FastifyInstance } from "fastify";
import websocket from "@fastify/websocket";
import { timingSafeEqual } from "node:crypto";
import type { AlertEvent, Reading, ServerMessage } from "@sector-001/core";
import { RulesEngine } from "./rules.js";
import type { HistoryStore } from "./history.js";

export interface HubOptions { mode: "demo" | "live"; token?: string; engine: RulesEngine; version?: string; maxAlerts?: number; history?: HistoryStore }

/** Holds the latest reading per (source, metric) and the recent alerts; fans out to sockets. */
export class Hub {
  readonly latest = new Map<string, Reading>();
  readonly alerts: AlertEvent[] = [];
  private readonly clients = new Set<(m: ServerMessage) => void>();
  constructor(private readonly o: HubOptions) {}
  get history(): HistoryStore | undefined { return this.o.history; }
  ingest(r: Reading): void {
    this.o.history?.record(r);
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
  app.get("/api/history", async (req, reply) => {
    if (!hub.history) return reply.code(503).send({ error: "history disabled" });
    const q = req.query as Record<string, string | undefined>;
    const { source, metric } = q;
    if (!source || !metric || source.length > 200 || metric.length > 300) return reply.code(400).send({ error: "source and metric are required" });
    const now = Date.now();
    const parseTime = (v: string | undefined, dflt: number | undefined) => {
      if (v === undefined || v === "") return dflt;
      const n = /^\d+$/.test(v) ? Number(v) : Date.parse(v);
      return Number.isFinite(n) && n >= 0 ? n : NaN;
    };
    const since = parseTime(q.since, now - 86_400_000); const until = parseTime(q.until, undefined);
    if (Number.isNaN(since) || Number.isNaN(until)) return reply.code(400).send({ error: "since/until must be epoch ms or an ISO date" });
    let limit: number | undefined;
    if (q.limit !== undefined) { limit = Number(q.limit); if (!Number.isInteger(limit) || limit < 1) return reply.code(400).send({ error: "limit must be a positive integer" }); }
    return hub.history.query({ source, metric, since: since!, until, limit });
  });
  app.get("/ws", { websocket: true }, (socket) => {
    const send = (m: ServerMessage) => { if (socket.readyState === 1) socket.send(JSON.stringify(m)); };
    send(hub.hello()); send(hub.snapshot());
    const detach = hub.attach(send);
    socket.on("close", detach);
    socket.on("error", detach);
  });
  return app;
}
