import http from "node:http";
import https from "node:https";
import type { Adapter, Reading } from "@sector-001/core";
import { infraRequest, parseJson, round1 } from "./infra-http.js";

export interface PiholeOptions {
  id: string; baseUrl: string;
  /** v6: the web/app password (from ${ENV}). Omit when the Pi-hole has no password. */
  password?: string;
  /** 6 (default) = REST API; 5 = legacy /admin/api.php?summaryRaw&auth=<token>. */
  apiVersion?: 5 | 6;
  /** v5 only: API token (Settings > API > Show token), from ${ENV}. */
  token?: string;
  /** PEM of a pinned certificate when baseUrl is https with a self-signed cert. */
  ca?: string; insecureTls?: boolean;
  timeoutMs?: number; now?: () => number;
}

interface V6Summary { queries?: { total?: number; blocked?: number; percent_blocked?: number }; clients?: { active?: number; total?: number }; gravity?: { domains_being_blocked?: number } }
interface V5Summary { dns_queries_today?: number; ads_blocked_today?: number; ads_percentage_today?: number; domains_being_blocked?: number; status?: string; unique_clients?: number; clients_ever_seen?: number }

const SESSION_SAFETY_MS = 15_000;

/**
 * Pi-hole read-only adapter. v6: POST /api/auth for a session id, then GET stats with the `sid` header; the session is
 * reused until near expiry (or a 401), and released with DELETE /api/auth on close. v5: single GET with the API token.
 * Emits aggregate numbers only: never client names, IPs or query domains.
 */
export class PiholeAdapter implements Adapter {
  readonly kind = "pihole";
  readonly id: string;
  private readonly url: URL;
  private readonly agent: http.Agent;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private sid: string | undefined; private sidExpires = 0;

  constructor(private readonly o: PiholeOptions) {
    this.id = o.id; this.url = new URL(o.baseUrl);
    if (this.url.protocol !== "https:" && this.url.protocol !== "http:") throw new Error("Pi-hole baseUrl must be http(s)");
    if ((o.apiVersion ?? 6) === 5 && !o.token) throw new Error("Pi-hole v5 mode needs an API token");
    this.now = o.now ?? Date.now; this.timeoutMs = o.timeoutMs ?? 8000;
    this.agent = this.url.protocol === "https:"
      ? new https.Agent({ ca: o.ca, rejectUnauthorized: !o.insecureTls, keepAlive: true, ...(o.ca ? { checkServerIdentity: () => undefined } : {}) })
      : new http.Agent({ keepAlive: true });
  }

  private req(method: "GET" | "POST" | "DELETE", path: string, headers?: Record<string, string>, body?: string) {
    return infraRequest({ url: this.url, method, path, headers, body, agent: this.agent, timeoutMs: this.timeoutMs, label: "Pi-hole" });
  }

  private loginInFlight: Promise<string | undefined> | undefined;
  /** Concurrent callers share one login so parallel requests never burn extra Pi-hole sessions. */
  private login(): Promise<string | undefined> {
    this.loginInFlight ??= this.doLogin().finally(() => { this.loginInFlight = undefined; });
    return this.loginInFlight;
  }

  private async doLogin(): Promise<string | undefined> {
    if (!this.o.password) return undefined;
    const r = await this.req("POST", "/api/auth", undefined, JSON.stringify({ password: this.o.password }));
    if (r.status === 401 || r.status === 403) throw new Error("Pi-hole rejected the password (use the web/app password; check it is set in .env)");
    if (r.status !== 200) throw new Error(`Pi-hole returned HTTP ${r.status} for /api/auth`);
    const s = parseJson<{ session?: { valid?: boolean; sid?: string | null; validity?: number } }>(r.body, "Pi-hole").session;
    if (!s?.valid || !s.sid) throw new Error("Pi-hole rejected the password (use the web/app password; check it is set in .env)");
    this.sid = s.sid; this.sidExpires = this.now() + Math.max(0, (s.validity ?? 300) * 1000 - SESSION_SAFETY_MS);
    return this.sid;
  }

  private async v6Get<T>(path: string, retried = false): Promise<T> {
    if (this.o.password && (!this.sid || this.now() >= this.sidExpires)) await this.login();
    const sentSid = this.sid;
    const r = await this.req("GET", path, sentSid ? { sid: sentSid } : undefined);
    if ((r.status === 401 || r.status === 403) && this.o.password && !retried) { if (this.sid === sentSid) this.sid = undefined; await this.login(); return this.v6Get<T>(path, true); }
    if (r.status === 401 || r.status === 403) throw new Error("Pi-hole requires a password: set password: \"${PIHOLE_PASSWORD}\"");
    if (r.status !== 200) throw new Error(`Pi-hole returned HTTP ${r.status} for ${path}`);
    return parseJson<T>(r.body, "Pi-hole");
  }

  async poll(): Promise<Reading[]> {
    const at = this.now(); const out: Reading[] = [];
    const push = (metric: string, value: number | boolean, unit?: string) => out.push({ source: this.id, metric: `pihole.${metric}`, value, ...(unit ? { unit } : {}), at });
    const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

    if ((this.o.apiVersion ?? 6) === 5) {
      const r = await this.req("GET", `/admin/api.php?summaryRaw&auth=${encodeURIComponent(this.o.token ?? "")}`);
      if (r.status !== 200) throw new Error(`Pi-hole returned HTTP ${r.status} for /admin/api.php`);
      const s = parseJson<V5Summary | unknown[]>(r.body, "Pi-hole");
      if (Array.isArray(s) || typeof (s as V5Summary).dns_queries_today !== "number") throw new Error("Pi-hole v5 rejected the API token (Settings > API > Show API token)");
      const v = s as V5Summary;
      push("queries_today", v.dns_queries_today!);
      if (num(v.ads_blocked_today)) push("blocked_today", v.ads_blocked_today);
      if (num(v.ads_percentage_today)) push("blocked_pct", round1(v.ads_percentage_today), "%");
      if (v.status) push("blocking", v.status === "enabled");
      if (num(v.domains_being_blocked)) push("gravity_domains", v.domains_being_blocked);
      if (num(v.unique_clients)) push("clients.active", v.unique_clients);
      if (num(v.clients_ever_seen)) push("clients.total", v.clients_ever_seen);
      return out;
    }

    const [sum, blk] = await Promise.all([this.v6Get<V6Summary>("/api/stats/summary"), this.v6Get<{ blocking?: string }>("/api/dns/blocking")]);
    if (num(sum.queries?.total)) push("queries_today", sum.queries.total);
    if (num(sum.queries?.blocked)) push("blocked_today", sum.queries.blocked);
    if (num(sum.queries?.percent_blocked)) push("blocked_pct", round1(sum.queries.percent_blocked), "%");
    if (typeof blk.blocking === "string") push("blocking", blk.blocking === "enabled");
    if (num(sum.gravity?.domains_being_blocked)) push("gravity_domains", sum.gravity.domains_being_blocked);
    if (num(sum.clients?.active)) push("clients.active", sum.clients.active);
    if (num(sum.clients?.total)) push("clients.total", sum.clients.total);
    return out;
  }

  /** Releases the v6 session (Pi-hole limits concurrent sessions) and closes sockets. */
  async close() {
    const sid = this.sid; this.sid = undefined;
    if (sid) await this.req("DELETE", "/api/auth", { sid }).catch(() => undefined);
    this.agent.destroy();
  }
}
