import Fastify, { type FastifyInstance } from "fastify";
import websocket from "@fastify/websocket";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve as resolvePath, sep } from "node:path";
import { createHash, timingSafeEqual } from "node:crypto";
import type { AlertEvent, Reading, ServerMessage } from "@sector-001/core";
import { RulesEngine } from "./rules.js";
import type { HistoryResult, HistoryStore } from "./history.js";
import type { CommandService } from "./commands/service.js";
import type { AuditLog } from "./commands/audit.js";

export interface HubOptions { mode: "demo" | "live"; token?: string; engine: RulesEngine; version?: string; maxAlerts?: number; history?: HistoryStore }

/** Holds the latest reading per (source, metric) and the recent alerts; fans out to sockets. */
export class Hub {
  readonly latest = new Map<string, Reading>();
  readonly alerts: AlertEvent[] = [];
  /** Optional hook: called for every alert the engine emits (used by command automation). */
  onAlert?: (a: AlertEvent) => void;
  private readonly clients = new Set<(m: ServerMessage) => void>();
  constructor(private readonly o: HubOptions) {}
  get mode(): "demo" | "live" { return this.o.mode; }
  get history(): HistoryStore | undefined { return this.o.history; }
  ingest(r: Reading): void {
    this.o.history?.record(r);
    this.latest.set(`${r.source}|${r.metric}`, r);
    this.broadcast({ type: "reading", reading: r });
    for (const a of this.o.engine.evaluate(r)) {
      this.alerts.push(a);
      if (this.alerts.length > (this.o.maxAlerts ?? 200)) this.alerts.shift();
      this.broadcast({ type: "alert", alert: a });
      try { this.onAlert?.(a); } catch { /* automation must never break ingest */ }
    }
  }
  snapshot(): ServerMessage {
    return { type: "snapshot", readings: [...this.latest.values()], alerts: this.alerts.slice(-50) };
  }
  hello(): ServerMessage { return { type: "hello", version: this.o.version ?? "0.1.0", mode: this.o.mode }; }
  attach(send: (m: ServerMessage) => void): () => void { this.clients.add(send); return () => this.clients.delete(send); }
  /** Used by the command service. Messages carry ids and summaries only, never params. */
  publish(m: ServerMessage): void { this.broadcast(m); }
  private broadcast(m: ServerMessage): void { for (const c of this.clients) c(m); }
}

function tokenOk(expected: string | undefined, given: string | undefined): boolean {
  if (!expected) return true; // demo mode only; config validation forces a token in live mode
  if (!given) return false;
  const a = Buffer.from(expected); const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

const MAX_BATCH_SERIES = 50;
const parseTime = (v: string | undefined, dflt: number | undefined) => {
  if (v === undefined || v === "") return dflt;
  const n = /^\d+$/.test(v) ? Number(v) : Date.parse(v);
  return Number.isFinite(n) && n >= 0 ? n : NaN;
};

export interface CommandRoutes { commands: CommandService; audit: AuditLog }

/** Short, non-reversible id for the audit log. Never the token itself. */
const actorOf = (token: string | undefined) => (token ? createHash("sha256").update(token).digest("hex").slice(0, 8) : "anonymous");

export interface ServerOptions { /** Demo only: directory of the built UI. Refused when a token is set or in live mode. */ staticDir?: string }

const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2", ".map": "application/json", ".txt": "text/plain; charset=utf-8" };
const STATIC_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "content-security-policy": "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};

/** Resolve a request path to a file strictly inside root, or undefined. Rejects NUL, backslashes and any traversal. */
function staticFile(root: string, urlPath: string): string | undefined {
  let p: string;
  try { p = decodeURIComponent(urlPath); } catch { return undefined; }
  if (p.includes("\0") || p.includes("\\")) return undefined;
  const full = resolvePath(root, "." + (p.startsWith("/") ? p : `/${p}`));
  if (full !== root && !full.startsWith(root + sep)) return undefined;
  try { return statSync(full).isFile() ? full : undefined; } catch { return undefined; }
}

export async function buildServer(hub: Hub, token: string | undefined, cmd?: CommandRoutes, opts: ServerOptions = {}): Promise<FastifyInstance> {
  if (cmd && hub.mode === "live" && !token) throw new Error("commands require a server token in live mode");
  if (opts.staticDir && (token || hub.mode === "live")) throw new Error("static UI serving is demo-only and token-less");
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
    const since = parseTime(q.since, now - 86_400_000); const until = parseTime(q.until, undefined);
    if (Number.isNaN(since) || Number.isNaN(until)) return reply.code(400).send({ error: "since/until must be epoch ms or an ISO date" });
    let limit: number | undefined;
    if (q.limit !== undefined) { limit = Number(q.limit); if (!Number.isInteger(limit) || limit < 1) return reply.code(400).send({ error: "limit must be a positive integer" }); }
    return hub.history.query({ source, metric, since: since!, until, limit });
  });
  /** Batched variant for the UI prefill: `series=source|metric,source|metric` (max 50), same bounds and bucketing per series. */
  app.get("/api/history/batch", async (req, reply) => {
    if (!hub.history) return reply.code(503).send({ error: "history disabled" });
    const q = req.query as Record<string, string | undefined>;
    const items = (q.series ?? "").split(",").filter(Boolean);
    if (items.length === 0 || items.length > MAX_BATCH_SERIES) return reply.code(400).send({ error: `series must list 1 to ${MAX_BATCH_SERIES} source|metric pairs` });
    const pairs: Array<{ source: string; metric: string }> = [];
    for (const it of items) {
      const i = it.indexOf("|"); const source = it.slice(0, i); const metric = it.slice(i + 1);
      if (i < 1 || !metric || source.length > 200 || metric.length > 300) return reply.code(400).send({ error: "each series must be source|metric" });
      pairs.push({ source, metric });
    }
    const since = parseTime(q.since, Date.now() - 86_400_000);
    if (Number.isNaN(since)) return reply.code(400).send({ error: "since must be epoch ms or an ISO date" });
    let limit: number | undefined;
    if (q.limit !== undefined) { limit = Number(q.limit); if (!Number.isInteger(limit) || limit < 1) return reply.code(400).send({ error: "limit must be a positive integer" }); }
    const series: Record<string, HistoryResult> = {};
    for (const p of pairs) series[`${p.source}|${p.metric}`] = hub.history.query({ ...p, since: since!, limit });
    return { series };
  });
  const needCmd = (reply: { code: (n: number) => { send: (b: unknown) => unknown } }) => reply.code(503).send({ error: "commands_unavailable" });
  const actor = (req: { headers: { authorization?: string }; url: string }) => actorOf(req.headers.authorization?.replace(/^Bearer /, "") ?? new URL(req.url, "http://x").searchParams.get("token") ?? undefined);
  const send = (reply: { code: (n: number) => { send: (b: unknown) => unknown } }, r: { ok: true; value: unknown } | { ok: false; status: number; error: string; message?: string }) =>
    r.ok ? r.value : reply.code(r.status).send({ error: r.error, ...(r.message ? { message: r.message } : {}) });
  app.get("/api/commands", async (_req, reply) => (cmd ? { commands: cmd.commands.describe() } : needCmd(reply)));
  app.post("/api/commands/propose", async (req, reply) => {
    if (!cmd) return needCmd(reply);
    const b = req.body as Record<string, unknown> | null;
    if (!b || typeof b !== "object" || typeof b.adapter !== "string" || typeof b.command !== "string" || b.adapter.length > 100 || b.command.length > 100
      || (b.params !== undefined && (typeof b.params !== "object" || b.params === null || Array.isArray(b.params))))
      return reply.code(400).send({ error: "bad_request", message: "adapter, command and (optional) params object are required" });
    return send(reply, await cmd.commands.propose({ adapter: b.adapter, command: b.command, params: b.params ?? {}, actor: actor(req) }));
  });
  app.post("/api/commands/:id/confirm", async (req, reply) => {
    if (!cmd) return needCmd(reply);
    const b = (req.body ?? {}) as Record<string, unknown>;
    return send(reply, await cmd.commands.confirm((req.params as { id: string }).id, { actor: actor(req), params: b.params, paramsHash: typeof b.paramsHash === "string" ? b.paramsHash : undefined }));
  });
  app.post("/api/commands/:id/reject", async (req, reply) => {
    if (!cmd) return needCmd(reply);
    return send(reply, await cmd.commands.reject((req.params as { id: string }).id, { actor: actor(req) }));
  });
  app.get("/api/audit", async (req, reply) => {
    if (!cmd) return needCmd(reply);
    const raw = (req.query as { limit?: string }).limit;
    let limit = 50;
    if (raw !== undefined) { if (!/^\d{1,6}$/.test(raw) || Number(raw) < 1) return reply.code(400).send({ error: "limit must be a positive integer" }); limit = Math.min(500, Number(raw)); }
    return { entries: cmd.audit.tail(limit) };
  });
  if (opts.staticDir) {
    const root = resolvePath(opts.staticDir);
    const index = join(root, "index.html");
    if (!existsSync(index)) throw new Error("server.staticDir has no index.html (build the UI first)");
    app.setNotFoundHandler(async (req, reply) => {
      const path = req.url.split("?")[0]!;
      if ((req.method !== "GET" && req.method !== "HEAD") || path.startsWith("/api/") || path === "/ws") return reply.code(404).send({ error: "not_found" });
      let file = staticFile(root, path);
      if (!file && !extname(path) && !path.includes("..")) file = index; // SPA fallback only for extension-less routes
      if (!file) return reply.code(404).send({ error: "not_found" });
      reply.headers({ ...STATIC_HEADERS, "content-type": MIME[extname(file)] ?? "application/octet-stream", "cache-control": file === index ? "no-cache" : "public, max-age=3600" });
      return reply.send(readFileSync(file));
    });
  }
  app.get("/ws", { websocket: true }, (socket) => {
    const send = (m: ServerMessage) => { if (socket.readyState === 1) socket.send(JSON.stringify(m)); };
    send(hub.hello()); send(hub.snapshot());
    const detach = hub.attach(send);
    socket.on("close", detach);
    socket.on("error", detach);
  });
  return app;
}
