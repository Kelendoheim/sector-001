import http from "node:http";
import { z } from "zod";
import type { Adapter, CommandResult, CommandSpec, Reading } from "@sector-001/core";
import { isBareHost } from "./lan-http.js";

export interface NanoleafOptions {
  id: string;
  /** Controller LAN address: bare hostname or IP, optionally `:port` (default 16021). No scheme or path. */
  host: string;
  /** Auth token, from ${NANOLEAF_TOKEN}. It travels in the URL path (plain HTTP on the LAN); never logged or emitted. */
  token: string;
  timeoutMs?: number; now?: () => number;
  /** Cap on any response body. */
  maxBodyBytes?: number;
  /** Opt-in (config `commands.enabled`). Only when true does the adapter declare commands and ever send a non-GET request. */
  commandsEnabled?: boolean;
}

// Nanoleaf JSON is untyped and probed field by field; `any` is deliberate and local.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Res = Record<string, any>;
type Reply = { kind: "ok"; status: number; body: string } | { kind: "unreachable" } | { kind: "timeout" } | { kind: "toolarge" };

const TOKEN_RE = /^[A-Za-z0-9]{8,64}$/;
const MAX_PUT_RESPONSE = 16 * 1024;
const NanoSet = z.object({
  on: z.boolean().optional(),
  brightness: z.number().min(0).max(100).optional(),
  /** Colour temperature in Kelvin; also checked against the device's own range. */
  colorTemp: z.number().int().min(1200).max(6500).optional(),
}).strict().refine((p) => p.on !== undefined || p.brightness !== undefined || p.colorTemp !== undefined, { message: "nothing to change" });
const NanoEffect = z.object({ name: z.string().min(1).max(100) }).strict();
const NANOLEAF_COMMANDS: Record<string, CommandSpec> = {
  "nanoleaf.set": { name: "nanoleaf.set", description: "Switch, dim or set colour temperature (Kelvin) of the Nanoleaf panels", paramsSchema: NanoSet, physical: true, risk: "low" },
  "nanoleaf.effect": { name: "nanoleaf.effect", description: "Activate a saved Nanoleaf effect by name (must be in the controller's effect list)", paramsSchema: NanoEffect, physical: true, risk: "low" },
};
const REFUSED = (why: string): CommandResult => ({ ok: false, message: why });
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * Nanoleaf Light Panels / Shapes / Canvas local OpenAPI (plain HTTP, port 16021, `/api/v1/<token>/`).
 * By default STRICTLY READ-ONLY: the only request is `GET /api/v1/<token>/`. With `commandsEnabled: true` it declares
 * two commands (nanoleaf.set, nanoleaf.effect) that PUT; without it `commands` is undefined and `execute` refuses before any I/O.
 * Error text, the token and the host are never emitted or returned: every failure maps to a fixed message.
 */
export class NanoleafAdapter implements Adapter {
  readonly kind = "nanoleaf";
  readonly id: string;
  private readonly hostname: string; private readonly port: number;
  private readonly base: string;
  private readonly now: () => number; private readonly timeoutMs: number; private readonly maxBody: number;
  private info: Res | undefined;
  readonly commands?: Readonly<Record<string, CommandSpec>>;

  constructor(private readonly o: NanoleafOptions) {
    this.id = o.id;
    if (!o.token) throw new Error("Nanoleaf token is empty (set it via ${NANOLEAF_TOKEN}; hold the power button 5-7 s, then POST /api/v1/new within 30 s)");
    if (!TOKEN_RE.test(o.token)) throw new Error("Nanoleaf token has an unexpected format (expected letters and digits only)");
    const m = /^(.+?)(?::(\d{1,5}))?$/.exec(o.host ?? "");
    if (!m || !isBareHost(m[1]!)) throw new Error("Nanoleaf host must be a bare hostname or IP (optionally host:port), without scheme or path");
    this.hostname = m[1]!; this.port = m[2] ? Number(m[2]) : 16021;
    this.base = `/api/v1/${o.token}`;
    this.now = o.now ?? Date.now; this.timeoutMs = o.timeoutMs ?? 8000; this.maxBody = o.maxBodyBytes ?? 1024 * 1024;
    if (o.commandsEnabled === true) this.commands = NANOLEAF_COMMANDS;
  }

  private send(method: "GET" | "PUT", path: string, body: unknown, cap: number): Promise<Reply> {
    if (method === "PUT" && this.o.commandsEnabled !== true) throw new Error("nanoleaf commands are not enabled for this adapter");
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    return new Promise((resolve) => {
      let settled = false; let timedOut = false;
      const done = (r: Reply) => { if (!settled) { settled = true; resolve(r); } };
      const req = http.request({
        method, hostname: this.hostname, port: this.port, path: `${this.base}${path}`, timeout: this.timeoutMs, agent: false,
        headers: { Accept: "application/json", ...(payload ? { "Content-Type": "application/json", "Content-Length": payload.length } : {}) },
      }, (res) => {
        const chunks: Buffer[] = []; let n = 0; let big = false;
        res.on("data", (c: Buffer) => { n += c.length; if (n > cap) { big = true; res.destroy(); } else chunks.push(c); });
        res.on("error", () => done(big ? { kind: "toolarge" } : { kind: "unreachable" }));
        res.on("close", () => done(big ? { kind: "toolarge" } : { kind: "ok", status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      });
      req.on("timeout", () => { timedOut = true; req.destroy(); });
      req.on("error", () => done(timedOut ? { kind: "timeout" } : { kind: "unreachable" }));
      req.end(payload);
    });
  }

  /** Fixed-text failure for a reply that is not a 2xx. Never includes server text. */
  private static why(r: Reply): string {
    if (r.kind === "unreachable") return "controller unreachable";
    if (r.kind === "timeout") return "controller timed out";
    if (r.kind === "toolarge") return "controller response too large";
    if (r.status === 401 || r.status === 403) return "controller rejected the auth token";
    if (r.status === 404) return "controller does not know that resource";
    if (r.status === 400 || r.status === 422) return "controller refused the change";
    return "controller reported an error";
  }

  private async fetchInfo(): Promise<Res | "unreachable"> {
    const r = await this.send("GET", "/", undefined, this.maxBody);
    if (r.kind === "unreachable" || r.kind === "timeout") return "unreachable";
    if (r.kind !== "ok" || r.status !== 200) throw new Error(NanoleafAdapter.why(r));
    try {
      const j = JSON.parse(r.body) as unknown;
      if (!j || typeof j !== "object" || Array.isArray(j)) throw new Error("x");
      this.info = j as Res; return this.info;
    } catch { throw new Error("controller returned invalid JSON"); }
  }

  /**
   * One GET. An unreachable or timed-out controller yields `nanoleaf.online=false` (alert rule `nanoleaf-offline` has hysteresis);
   * a rejected token or garbage reply throws so the breaker reports `adapter.up=false`. Error text is never emitted.
   */
  async poll(): Promise<Reading[]> {
    const at = this.now();
    const rd = (metric: string, value: number | string | boolean, unit?: string): Reading => ({ source: this.id, metric: `nanoleaf.${metric}`, value, ...(unit ? { unit } : {}), at });
    const j = await this.fetchInfo();
    if (j === "unreachable") return [rd("online", false)];
    const s = (j.state ?? {}) as Res;
    const out: Reading[] = [rd("online", true)];
    if (typeof s.on?.value === "boolean") out.push(rd("on", s.on.value));
    if (finite(s.brightness?.value)) out.push(rd("brightness", s.brightness.value, "%"));
    if (finite(s.ct?.value)) out.push(rd("ct", s.ct.value, "K"));
    const eff = j.effects?.select;
    if (typeof eff === "string" && eff.length > 0) out.push(rd("effect", eff.slice(0, 100)));
    const np = j.panelLayout?.layout?.numPanels;
    if (finite(np)) out.push(rd("panels", np));
    return out;
  }

  async execute(name: string, params: unknown): Promise<CommandResult> {
    if (this.o.commandsEnabled !== true || !this.commands) throw new Error("nanoleaf commands are not enabled for this adapter");
    const spec = this.commands[name];
    if (!spec) return REFUSED("unknown command");
    const parsed = spec.paramsSchema.safeParse(params);
    if (!parsed.success) return REFUSED("invalid params");
    if (!this.info) {
      try { if ((await this.fetchInfo()) === "unreachable") return REFUSED("controller unreachable"); }
      catch (e) { return REFUSED(String((e as Error).message).startsWith("controller") ? (e as Error).message.slice(0, 80) : "controller reported an error"); }
    }
    const info = this.info!; const p = parsed.data as Record<string, unknown>;

    if (name === "nanoleaf.effect") {
      const list = info.effects?.effectsList;
      if (!Array.isArray(list) || !list.includes(p.name)) return REFUSED("unknown effect name");
      const r = await this.send("PUT", "/effects", { select: p.name }, MAX_PUT_RESPONSE);
      if (r.kind !== "ok" || r.status < 200 || r.status >= 300) return REFUSED(NanoleafAdapter.why(r));
      return { ok: true, message: "effect activated" };
    }
    // nanoleaf.set
    const st = (info.state ?? {}) as Res; const body: Res = {};
    if (typeof p.on === "boolean") body.on = { value: p.on };
    if (typeof p.brightness === "number") body.brightness = { value: Math.round(p.brightness) };
    if (typeof p.colorTemp === "number") {
      const lo = st.ct?.min; const hi = st.ct?.max;
      if (!finite(lo) || !finite(hi)) return REFUSED("device does not report a colour temperature range");
      if (p.colorTemp < lo || p.colorTemp > hi) return REFUSED("colour temperature outside this device's range");
      body.ct = { value: p.colorTemp };
    }
    const r = await this.send("PUT", "/state", body, MAX_PUT_RESPONSE);
    if (r.kind !== "ok" || r.status < 200 || r.status >= 300) return REFUSED(NanoleafAdapter.why(r));
    return { ok: true, message: "panels updated" };
  }

  close() { /* agent: false, nothing pooled */ }
}
