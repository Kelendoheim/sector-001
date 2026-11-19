import type { Adapter, Reading } from "@sector-001/core";

export interface MeaterOptions {
  id: string; email: string; password: string;
  /** Defaults to the official cloud API. Tests point this at a fake local server. */
  baseUrl?: string;
  timeoutMs?: number; now?: () => number;
}

interface Device {
  id: string;
  temperature?: { internal?: number; ambient?: number };
  cook?: { state?: string; temperature?: { target?: number }; time?: { remaining?: number } } | null;
}

export const DEFAULT_MEATER_URL = "https://public-api.cloud.meater.com/v1";
const round1 = (n: number) => Math.round(n * 10) / 10;
const LOOPBACK = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);

class HttpError extends Error { constructor(readonly status: number) { super(`HTTP ${status}`); } }

/**
 * MEATER Cloud REST API (official, beta). Read-only: POST /login, then GET /devices.
 * The API only lists probes that are connected to the cloud, so an empty list is normal, not an error.
 * Never emits device ids, cook names, user ids or credentials. Token lives in memory only.
 * The API documents all temperatures as Celsius and offers no battery or signal field, so none is emitted.
 */
export class MeaterAdapter implements Adapter {
  readonly kind = "meater";
  readonly id: string;
  private readonly base: string;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private token: string | undefined;
  private order: string[] = [];          // device ids in first-seen order -> probe numbers (ids never leave this class)
  private known = new Set<number>();

  constructor(private readonly o: MeaterOptions) {
    this.id = o.id;
    if (!o.email) throw new Error("MEATER email is empty (set MEATER_EMAIL)");
    if (!o.password) throw new Error("MEATER password is empty (set MEATER_PASSWORD)");
    this.base = (o.baseUrl ?? DEFAULT_MEATER_URL).replace(/\/+$/, "");
    const u = new URL(this.base);
    if (u.protocol !== "https:" && !LOOPBACK.has(u.hostname)) throw new Error("MEATER baseUrl must use https; credentials are never sent over plain http");
    this.now = o.now ?? Date.now; this.timeoutMs = o.timeoutMs ?? 10000;
  }

  private async request<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.base}${path}`, {
        method, signal: AbortSignal.timeout(this.timeoutMs),
        headers: { Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}), ...(this.token && path !== "/login" ? { Authorization: `Bearer ${this.token}` } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw new Error("cannot reach the MEATER cloud API (check this machine's internet connection, or the baseUrl)");
    }
    if (!res.ok) throw new HttpError(res.status);
    try { return (await res.json()) as T; } catch { throw new Error("MEATER cloud API returned invalid JSON"); }
  }

  private async login(): Promise<void> {
    try {
      const r = await this.request<{ data?: { token?: string } }>("POST", "/login", { email: this.o.email, password: this.o.password });
      if (!r.data?.token) throw new Error("MEATER login response had no token (the beta API may have changed)");
      this.token = r.data.token;
    } catch (e) {
      this.token = undefined;
      if (e instanceof HttpError) throw this.explain(e, true);
      throw e;
    }
  }

  private explain(e: HttpError, atLogin: boolean): Error {
    if (e.status === 401 || e.status === 403) return new Error(atLogin
      ? "MEATER rejected the email or password; check MEATER_EMAIL and MEATER_PASSWORD (the MEATER app account, not a social login)"
      : "MEATER rejected the session token again after a fresh login");
    if (e.status === 429) return new Error("MEATER rate limit hit (HTTP 429); use a longer intervalMs (the API recommends at most 2 requests per minute)");
    if (e.status >= 500) return new Error(`MEATER cloud API is unavailable (HTTP ${e.status}); this is on their side, retrying later`);
    return new Error(`MEATER cloud API returned HTTP ${e.status}`);
  }

  private async devices(): Promise<Device[]> {
    if (!this.token) await this.login();
    for (let attempt = 0; ; attempt++) {
      try {
        const r = await this.request<{ data?: { devices?: Device[] } }>("GET", "/devices");
        return r.data?.devices ?? [];
      } catch (e) {
        if (!(e instanceof HttpError)) throw e;
        if (e.status === 401 && attempt === 0) { await this.login(); continue; }   // token expired: log in once more
        throw this.explain(e, false);
      }
    }
  }

  async poll(): Promise<Reading[]> {
    const list = await this.devices();
    const at = this.now(); const out: Reading[] = [];
    const push = (metric: string, value: number | string | boolean, unit?: string, tags?: Record<string, string>) =>
      out.push({ source: this.id, metric: `meater.${metric}`, value, ...(unit ? { unit } : {}), at, ...(tags ? { tags } : {}) });

    push("online", list.length);
    const seen = new Set<number>();
    for (const d of list) {
      let idx = this.order.indexOf(d.id); if (idx < 0) idx = this.order.push(d.id) - 1;
      const n = idx + 1; seen.add(n); const p = `probe.${n}`;
      const internal = d.temperature?.internal, ambient = d.temperature?.ambient;
      const target = d.cook?.temperature?.target, remaining = d.cook?.time?.remaining;
      if (typeof internal === "number") push(`${p}.internal_c`, round1(internal), "°C");
      if (typeof ambient === "number") push(`${p}.ambient_c`, round1(ambient), "°C");
      if (d.cook && typeof target === "number") push(`${p}.target_c`, round1(target), "°C");
      push(`${p}.cook_state`, d.cook?.state ?? "none");
      if (d.cook && typeof remaining === "number" && remaining >= 0) push(`${p}.remaining_s`, Math.round(remaining), "s");
      const reached = typeof internal === "number" && typeof target === "number" && d.cook != null && internal >= target;
      push(`${p}.target_reached`, reached, undefined, reached ? { internal_c: String(round1(internal)), target_c: String(round1(target)) } : undefined);
    }
    for (const n of this.known) if (!seen.has(n)) { push(`probe.${n}.cook_state`, "gone"); push(`probe.${n}.target_reached`, false); }
    this.known = seen;
    return out;
  }
}
