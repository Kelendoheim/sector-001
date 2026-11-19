import http from "node:http";
import { z } from "zod";
import type { Adapter, Reading } from "@sector-001/core";
import { GuardedAdapter, type GuardOptions } from "./breaker.js";
import { infraRequest, parseJson } from "./infra-http.js";

export interface RoborockOptions {
  id: string;
  /** Sidecar address. Loopback only: http://127.0.0.1:<port> (or localhost / [::1]). Anything else is refused. */
  baseUrl: string;
  /** Sidecar bearer token, from ${ROBOROCK_SIDECAR_TOKEN}. At least 16 characters. Never logged or emitted. */
  token: string;
  timeoutMs?: number; now?: () => number;
}

export const NEEDS_LOGIN_TEXT = "Roborock session expired: run roborock-login on the host, then restart the sidecar";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const NAME = /^[a-z0-9_]{1,40}$/;

/** The sidecar is a separate trust zone: everything it returns is validated here, and unknown fields are dropped. */
const StatusSchema = z.union([
  z.object({ needs_login: z.literal(true) }),
  z.object({
    needs_login: z.literal(false),
    state: z.string().regex(NAME), battery: z.number().int().min(0).max(100), charging: z.boolean(),
    error_code: z.number().int().min(0).max(100_000), clean_area_m2: z.number().min(0).max(100_000), clean_duration_s: z.number().int().min(0).max(10_000_000),
    age_s: z.number().int().min(0).max(100_000_000),
  }),
]);
const ConsumablesSchema = z.union([
  z.object({ needs_login: z.literal(true) }),
  z.object({
    needs_login: z.literal(false),
    consumables: z.record(z.string().regex(NAME), z.object({ pct_remaining: z.number().int().min(0).max(100) })),
  }),
]);

class NeedsLoginError extends Error { constructor() { super("Roborock session needs login"); } }

/**
 * Reads the Roborock sidecar (sidecar/roborock, python-roborock pinned). Strictly GET, loopback only, bearer token.
 * Emits scalars only: no map, room names, device ids or free text. Error text is fixed; the token is never echoed.
 */
export class RoborockAdapter implements Adapter {
  readonly kind = "roborock";
  readonly id: string;
  /** True once the sidecar has said the stored session is invalid; cleared by the next good poll. */
  needsLogin = false;
  private readonly url: URL;
  private readonly agent = new http.Agent({ keepAlive: true });
  private readonly now: () => number; private readonly timeoutMs: number;

  constructor(private readonly o: RoborockOptions) {
    this.id = o.id; this.now = o.now ?? Date.now; this.timeoutMs = o.timeoutMs ?? 8000;
    let u: URL;
    try { u = new URL(o.baseUrl); } catch { throw new Error("Roborock baseUrl must be a loopback http URL such as http://127.0.0.1:8008"); }
    if (u.protocol !== "http:" || !LOOPBACK_HOSTS.has(u.hostname) || u.username || u.password || u.pathname !== "/" || u.search || u.hash) {
      throw new Error("Roborock baseUrl must be a loopback http URL such as http://127.0.0.1:8008 (the sidecar never listens on the LAN)");
    }
    if (typeof o.token !== "string" || o.token.length < 16) throw new Error("Roborock needs token: \"${ROBOROCK_SIDECAR_TOKEN}\" (at least 16 characters, same as the sidecar)");
    this.url = u;
  }

  private async get<T>(path: string, schema: z.ZodType<T>): Promise<T> {
    const r = await infraRequest({ url: this.url, method: "GET", path, headers: { Authorization: `Bearer ${this.o.token}` }, agent: this.agent, timeoutMs: this.timeoutMs, label: "Roborock sidecar" });
    if (r.status === 401) throw new Error("Roborock sidecar rejected the token (check ROBOROCK_SIDECAR_TOKEN matches the sidecar)");
    if (r.status === 503) throw new Error("Roborock sidecar has no data yet (vacuum unreachable or circuit open)");
    if (r.status !== 200) throw new Error(`Roborock sidecar returned HTTP ${r.status}`);
    const parsed = schema.safeParse(parseJson<unknown>(r.body, "Roborock sidecar"));
    if (!parsed.success) throw new Error("Roborock sidecar returned an unexpected response");
    return parsed.data;
  }

  async poll(): Promise<Reading[]> {
    const at = this.now(); const out: Reading[] = [];
    const push = (metric: string, value: number | boolean | string, unit?: string) => out.push({ source: this.id, metric: `roborock.${metric}`, value, ...(unit ? { unit } : {}), at });
    const s = await this.get("/status", StatusSchema);
    if (s.needs_login) { this.needsLogin = true; throw new NeedsLoginError(); }
    const c = await this.get("/consumables", ConsumablesSchema);
    if (c.needs_login) { this.needsLogin = true; throw new NeedsLoginError(); }
    this.needsLogin = false;
    push("needs_login", false);
    push("state", s.state); push("battery", s.battery, "%"); push("charging", s.charging); push("error", s.error_code);
    // Companion for the low-battery rule: a docked vacuum at low charge is normal, so it reads 100 while charging.
    push("battery_discharging_pct", s.charging ? 100 : s.battery, "%");
    push("clean_area", s.clean_area_m2, "m2"); push("clean_duration_s", s.clean_duration_s, "s"); push("data_age_s", s.age_s, "s");
    for (const [name, v] of Object.entries(c.consumables)) push(`consumable.${name}_pct`, v.pct_remaining, "%");
    return out;
  }

  close() { this.agent.destroy(); }
}

/** Breaker for the sidecar: patient (a login problem must not be retried quickly) and it turns needs_login into a visible reading. */
export const ROBOROCK_GUARD: GuardOptions = { failThreshold: 3, baseCooldownMs: 60_000, maxCooldownMs: 600_000, timeoutMs: 20_000 };

export class RoborockGuard extends GuardedAdapter {
  constructor(private readonly rb: RoborockAdapter, o: GuardOptions = {}) { super(rb, { ...ROBOROCK_GUARD, ...o }); this.now = o.now ?? Date.now; }
  private readonly now: () => number;
  override async poll(): Promise<Reading[]> {
    const rs = await super.poll();
    if (this.rb.needsLogin && !rs.some((r) => r.metric === "roborock.needs_login")) {
      rs.push({ source: this.id, metric: "roborock.needs_login", value: true, at: this.now(), tags: { message: NEEDS_LOGIN_TEXT } });
    }
    return rs;
  }
}
