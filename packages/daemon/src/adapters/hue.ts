import https from "node:https";
import { createHash, X509Certificate } from "node:crypto";
import { z } from "zod";
import type { Adapter, CommandResult, CommandSpec, Reading } from "@sector-001/core";
import { isBareHost } from "./lan-http.js";
import { safeName } from "./unifi.js";

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
/** SHA-256 of the first certificate in a PEM, or undefined if it does not parse. */
export function pinnedFingerprint(pem: string): string | undefined {
  try { return sha256(new X509Certificate(pem).raw); } catch { return undefined; }
}

/** Internal marker for an HTTP 429; converted to a fixed-text error before it leaves the adapter. */
class RateLimited extends Error { constructor(readonly waitMs: number) { super("rate limited"); } }

/** https.Agent that accepts exactly one certificate (by SHA-256 of its DER), regardless of chain or name. */
class PinnedAgent extends https.Agent {
  constructor(private readonly want: string) { super({ keepAlive: true, rejectUnauthorized: false }); }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Node's createConnection signature is loosely typed
  override createConnection(options: any, cb?: any): any {
    const sock = (super.createConnection as (o: unknown, c?: unknown) => import("node:tls").TLSSocket).call(this, options, cb);
    sock.once("secureConnect", () => {
      const raw = sock.getPeerCertificate().raw;
      if (!raw || sha256(raw) !== this.want) sock.destroy(Object.assign(new Error("pin mismatch"), { code: "CERT_PIN_MISMATCH" }));
    });
    return sock;
  }
}

export interface HueOptions {
  id: string;
  /** Bridge LAN address: bare hostname or IP, optionally `:port`. No scheme or path. */
  host: string;
  /** Application key, from ${HUE_APP_KEY}. Sent only in the `hue-application-key` header. */
  appKey: string;
  /** PEM of the bridge's certificate (preferred: pin it). */
  ca?: string;
  /** Last resort: skip certificate verification. Off by default. */
  insecureTls?: boolean;
  timeoutMs?: number; now?: () => number;
  /** Cap on any single REST response body. */
  maxBodyBytes?: number;
  reconnectBaseMs?: number; reconnectMaxMs?: number;
  /** Pause between the GETs of one sync. Bridges answer HTTP 429 to bursts; default 150 ms (8 requests is about 1.2 s). */
  requestSpacingMs?: number;
  /** Longest we will wait on a 429 Retry-After before giving up on this sync. Default 5000 ms. */
  maxRetryWaitMs?: number;
  /** The bridge sends keep-alives about every 2 minutes; a stream silent for longer is dropped and reconnected. */
  streamIdleMs?: number;
  /** Opt-in (config `commands.enabled`). Only when true does the adapter declare commands and ever send a non-GET request. */
  commandsEnabled?: boolean;
}

// Hue v2 JSON is untyped and probed defensively field by field; `any` here is deliberate and local.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Res = Record<string, any>;
const READ_TYPES = ["device", "light", "zigbee_connectivity", "room", "zone", "motion", "temperature", "device_power"] as const;
/** Extra resources fetched only when commands are enabled, so ids can be checked against what the bridge actually has. */
const COMMAND_TYPES = ["grouped_light", "scene"] as const;
const TYPES = [...READ_TYPES, ...COMMAND_TYPES] as const;
type Type = (typeof TYPES)[number];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ROOM_LIGHTS = 10;
const MAX_PUT_RESPONSE = 64 * 1024;
const Level = z.number().min(0).max(100);
const LightSet = z.object({
  id: z.string().regex(UUID).optional(),
  roomName: z.string().min(1).max(64).optional(),
  on: z.boolean().optional(),
  brightness: Level.optional(),
  /** Colour temperature in mirek (153 = coolest, 500 = warmest). */
  colorTemp: z.number().int().min(153).max(500).optional(),
}).strict().refine((p) => (p.id === undefined) !== (p.roomName === undefined), { message: "give exactly one of id or roomName" })
  .refine((p) => p.on !== undefined || p.brightness !== undefined || p.colorTemp !== undefined, { message: "nothing to change" });
const GroupSet = z.object({ id: z.string().regex(UUID), on: z.boolean().optional(), brightness: Level.optional() }).strict()
  .refine((p) => p.on !== undefined || p.brightness !== undefined, { message: "nothing to change" });
const SceneActivate = z.object({ sceneId: z.string().regex(UUID) }).strict();
const HUE_COMMANDS: Record<string, CommandSpec> = {
  "light.set": { name: "light.set", description: "Switch, dim or set colour temperature of one light (id) or every light in a room (roomName)", paramsSchema: LightSet, physical: true, risk: "low" },
  "group.set": { name: "group.set", description: "Switch or dim a whole room or zone (grouped_light id, or room/zone id)", paramsSchema: GroupSet, physical: true, risk: "medium" },
  "scene.activate": { name: "scene.activate", description: "Recall a saved Hue scene by id", paramsSchema: SceneActivate, physical: true, risk: "medium" },
};
const REFUSED = (why: string): CommandResult => ({ ok: false, message: why });
const MAX_SSE_BUFFER = 1024 * 1024;
const TLS_CODES = ["CERT_PIN_MISMATCH", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "CERT_HAS_EXPIRED", "ERR_TLS_CERT_ALTNAME_INVALID", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY"];
const round1 = (n: number) => Math.round(n * 10) / 10;

function merge(into: Res, patch: Res): Res {
  for (const [k, v] of Object.entries(patch)) {
    const cur = into[k];
    into[k] = v && typeof v === "object" && !Array.isArray(v) && cur && typeof cur === "object" && !Array.isArray(cur) ? merge(cur as Res, v as Res) : v;
  }
  return into;
}

/**
 * Philips Hue bridge, local API v2 (CLIP). By default STRICTLY READ-ONLY: the only requests are GET of resource lists and
 * the GET event stream. With `commandsEnabled: true` it additionally declares three commands (light.set, group.set,
 * scene.activate) that PUT to the bridge; without it `commands` is undefined and `execute` refuses before any I/O.
 * Emits counts, averages and levels only; never the application key, bridge address, serials or MACs.
 * Room/zone/device names are the user's own and become metric names (like UniFi device names).
 */
export class HueAdapter implements Adapter {
  readonly kind = "hue";
  readonly id: string;
  private readonly hostname: string; private readonly port: number;
  private readonly agent: https.Agent;
  private readonly spacingMs: number; private readonly maxRetryWaitMs: number;
  private readonly now: () => number;
  private readonly timeoutMs: number; private readonly maxBody: number;
  private readonly baseMs: number; private readonly maxMs: number; private readonly idleMs: number;
  private state = new Map<Type, Map<string, Res>>();
  private closed = false;
  private readonly types: readonly Type[];
  /** Declared only when the operator enabled commands; otherwise undefined and the adapter is provably GET-only. */
  readonly commands?: Readonly<Record<string, CommandSpec>>;
  private stops = new Set<() => void>();

  constructor(private readonly o: HueOptions) {
    this.id = o.id;
    if (!o.appKey) throw new Error("Hue appKey is empty (set it via ${HUE_APP_KEY}; press the bridge button and create a key first)");
    const m = /^(.+?)(?::(\d{1,5}))?$/.exec(o.host ?? "");
    if (!m || !isBareHost(m[1]!)) throw new Error("Hue host must be a bare hostname or IP (optionally host:port), without scheme or path");
    this.hostname = m[1]!; this.port = m[2] ? Number(m[2]) : 443;
    this.spacingMs = o.requestSpacingMs ?? 150; this.maxRetryWaitMs = o.maxRetryWaitMs ?? 5000;
    this.now = o.now ?? Date.now; this.timeoutMs = o.timeoutMs ?? 8000; this.maxBody = o.maxBodyBytes ?? 4 * 1024 * 1024;
    this.baseMs = o.reconnectBaseMs ?? 2000; this.maxMs = o.reconnectMaxMs ?? 60_000; this.idleMs = o.streamIdleMs ?? 180_000;
    // With a pinned cert, trust is "this exact certificate", so the name check is skipped (bridges present their own id as CN, not their IP).
    // The chain is still verified against the pinned cert, so any other certificate is rejected.
    this.types = o.commandsEnabled === true ? TYPES : READ_TYPES;
    if (o.commandsEnabled === true) this.commands = HUE_COMMANDS;
    // Trust is "this exact certificate": (1) a self-signed pinned cert verifies as its own CA; (2) a bridge leaf signed by a private CA that
    // is not in the pinned file cannot chain, so the presented cert's SHA-256 must equal the pinned cert's SHA-256 instead.
    const want = o.ca && !o.insecureTls ? pinnedFingerprint(o.ca) : undefined;
    // rejectUnauthorized:false skips Node's identity callback entirely, so the pin is enforced in createConnection on `secureConnect`,
    // which always runs: a wrong certificate destroys the socket before any request (and the app key header) is written.
    this.agent = want ? new PinnedAgent(want) : new https.Agent({ ca: o.ca, rejectUnauthorized: !o.insecureTls, keepAlive: true, ...(o.ca ? { checkServerIdentity: () => undefined } : {}) });
  }

  private fail(e: NodeJS.ErrnoException): Error {
    // Never forward e.message: Node embeds the address in it.
    if (e.code && TLS_CODES.includes(e.code)) return new Error(`bridge certificate is not trusted (${e.code}); pin it with caFile (pnpm run pin-cert <host>) or, as a last resort, insecureTls: true`);
    if (e instanceof RateLimited) return new Error("bridge is rate limiting requests (HTTP 429); polling will back off and retry");
    if (e.message === "bridge timed out" || e.message === "bridge response too large" || e.message.startsWith("bridge ")) return e;
    return new Error(`bridge unreachable (${e.code ?? "network error"}); check the host, that the bridge is powered, and that this machine can reach it`);
  }

  private request(path: string, onRes: (res: import("node:http").IncomingMessage, reject: (e: Error) => void) => void, accept: string, timeout: number): { done: Promise<void>; abort: () => void } {
    let abort = () => undefined as void;
    const done = new Promise<void>((resolve, reject) => {
      const req = https.request({
        agent: this.agent, method: "GET", hostname: this.hostname, port: this.port, path, timeout,
        headers: { "hue-application-key": this.o.appKey, Accept: accept },
      }, (res) => {
        if (res.statusCode === 401 || res.statusCode === 403) { res.resume(); return reject(new Error("bridge rejected the application key (check HUE_APP_KEY; create a new one by pressing the bridge button)")); }
        if (res.statusCode === 429) { res.resume(); const ra = Number(res.headers["retry-after"]); return reject(new RateLimited(Number.isFinite(ra) && ra >= 0 ? ra * 1000 : 1000)); }
        if (res.statusCode !== 200) { res.resume(); return reject(new Error(`bridge returned HTTP ${res.statusCode} for ${path.split("/").pop()}`)); }
        res.on("error", (e) => reject(this.fail(e)));
        res.on("close", resolve); res.on("aborted", () => reject(new Error("bridge stream aborted")));
        onRes(res, reject);
      });
      abort = () => req.destroy();
      req.on("timeout", () => req.destroy(new Error("bridge timed out")));
      req.on("error", (e: NodeJS.ErrnoException) => reject(this.fail(e)));
      req.end();
    });
    return { done, abort };
  }

  private getList(type: Type): Promise<Res[]> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = []; let n = 0;
      const r = this.request(`/clip/v2/resource/${type}`, (res, rej) => {
        res.on("data", (c: Buffer) => { n += c.length; if (n > this.maxBody) { rej(new Error("bridge response too large")); res.destroy(); } else chunks.push(c); });
        res.on("end", () => {
          try { const j = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { data?: unknown }; resolve(Array.isArray(j.data) ? (j.data as Res[]) : []); }
          catch { reject(new Error("bridge returned invalid JSON")); }
        });
      }, "application/json", this.timeoutMs);
      r.done.catch(reject);
    });
  }

  /** One GET with a single polite retry on HTTP 429 (waits the bridge's Retry-After, capped). Never echoes server text. */
  private async getListPaced(type: Type): Promise<Res[]> {
    for (let attempt = 0; ; attempt++) {
      try { return await this.getList(type); }
      catch (e) {
        const limited = e instanceof RateLimited;
        if (!limited) throw e;
        // eslint-disable-next-line preserve-caught-error -- fixed text only: the original error is internal and must not carry server details
        if (attempt >= 1 || e.waitMs > this.maxRetryWaitMs) throw new Error("bridge is rate limiting requests (HTTP 429); polling will back off and retry");
        await new Promise((r) => setTimeout(r, Math.max(e.waitMs, this.spacingMs)));
      }
    }
  }

  private syncing: Promise<void> | undefined;
  /** Requests go out one at a time, and overlapping callers (poll + event-stream resync) share a single sync. */
  private sync(): Promise<void> {
    this.syncing ??= (async () => {
      try {
        const next = new Map<Type, Map<string, Res>>();
        for (const [i, t] of this.types.entries()) {
          if (i > 0 && this.spacingMs > 0) await new Promise((r) => setTimeout(r, this.spacingMs));
          const list = await this.getListPaced(t);
          next.set(t, new Map(list.filter((x) => typeof x.id === "string").map((x) => [x.id as string, x])));
        }
        this.state = next;
      } finally { this.syncing = undefined; }
    })();
    return this.syncing;
  }

  /** Pure projection of the current state to readings. */
  private project(at: number): Reading[] {
    const out: Reading[] = [];
    const push = (metric: string, value: number | boolean, unit?: string) => out.push({ source: this.id, metric: `hue.${metric}`, value, ...(unit ? { unit } : {}), at });
    const S = (t: Type) => [...(this.state.get(t)?.values() ?? [])].sort((a, b) => String(a.id).localeCompare(String(b.id)));
    const devices = S("device"); const lights = S("light");
    const devById = new Map(devices.map((d) => [d.id as string, d]));
    const base = (x: Res) => safeName(String(x.metadata?.name ?? x.id));
    const unique = (items: Res[]) => {
      const c = new Map<string, number>(); for (const i of items) c.set(base(i), (c.get(base(i)) ?? 0) + 1);
      return (i: Res) => ((c.get(base(i)) ?? 0) > 1 ? `${base(i)}-${String(i.id).slice(0, 4)}` : base(i));
    };
    const devName = unique(devices);
    const nameOfOwner = (x: Res): string | undefined => { const d = devById.get(x.owner?.rid); return d ? devName(d) : undefined; };

    const conn = new Map<string, boolean>();                         // device id -> connected
    for (const z of S("zigbee_connectivity")) if (z.owner?.rid) conn.set(z.owner.rid, z.status === "connected");
    const reachable = (l: Res) => conn.get(l.owner?.rid) ?? true;
    const isOn = (l: Res) => l.on?.on === true && reachable(l);
    const lightName = (l: Res) => nameOfOwner(l) ?? base(l);

    push("lights.total", lights.length);
    push("lights.on", lights.filter(isOn).length);
    push("lights.unreachable", lights.filter((l) => !reachable(l)).length);
    const lightNames = new Map<string, number>(); for (const l of lights) lightNames.set(lightName(l), (lightNames.get(lightName(l)) ?? 0) + 1);
    for (const l of lights) {
      const n = lightName(l); push(`light.${(lightNames.get(n) ?? 0) > 1 ? `${n}-${String(l.id).slice(0, 4)}` : n}.reachable`, reachable(l));
    }

    const group = (kind: "room" | "zone", g: Res, members: Res[], name: string) => {
      const on = members.filter(isOn);
      const lvl = on.map((l) => l.dimming?.brightness).filter((b): b is number => typeof b === "number");
      push(`${kind}.${name}.lights_total`, members.length);
      push(`${kind}.${name}.lights_on`, on.length);
      push(`${kind}.${name}.lights_unreachable`, members.filter((l) => !reachable(l)).length);
      push(`${kind}.${name}.brightness_avg`, lvl.length ? round1(lvl.reduce((a, b) => a + b, 0) / lvl.length) : 0, "%");
    };
    const rooms = S("room"); const roomName = unique(rooms);
    for (const r of rooms) {
      const devs = new Set<string>((r.children ?? []).filter((c: Res) => c.rtype === "device").map((c: Res) => c.rid));
      group("room", r, lights.filter((l) => devs.has(l.owner?.rid)), roomName(r));
    }
    const zones = S("zone"); const zoneName = unique(zones);
    for (const z of zones) {
      const ids = new Set<string>((z.children ?? []).filter((c: Res) => c.rtype === "light").map((c: Res) => c.rid));
      group("zone", z, lights.filter((l) => ids.has(l.id)), zoneName(z));
    }

    for (const t of S("temperature")) {
      const n = nameOfOwner(t); const v = t.temperature?.temperature_report?.temperature ?? t.temperature?.temperature;
      if (n && typeof v === "number" && t.temperature?.temperature_valid !== false) push(`sensor.${n}.temperature_c`, round1(v), "°C");
    }
    for (const m of S("motion")) {
      const n = nameOfOwner(m); const v = m.motion?.motion_report?.motion ?? m.motion?.motion;
      if (n && typeof v === "boolean" && m.motion?.motion_valid !== false) push(`sensor.${n}.motion`, v);
    }
    for (const p of S("device_power")) {
      const n = nameOfOwner(p); const v = p.power_state?.battery_level;
      if (n && typeof v === "number") push(`device.${n}.battery_pct`, v, "%");
    }
    return out;
  }

  async poll(): Promise<Reading[]> { await this.sync(); return this.project(this.now()); }

  /** Apply one event-stream frame (an array of events) to the local state. */
  private apply(frame: unknown): void {
    if (!Array.isArray(frame)) return;
    for (const ev of frame as Res[]) {
      if (!ev || !Array.isArray(ev.data)) continue;
      for (const item of ev.data as Res[]) {
        const t = item?.type as Type; const id = item?.id;
        if (!this.types.includes(t) || typeof id !== "string") continue;
        const bucket = this.state.get(t) ?? new Map<string, Res>(); this.state.set(t, bucket);
        if (ev.type === "delete") bucket.delete(id);
        else if (ev.type === "add") bucket.set(id, item);
        else if (ev.type === "update") { const cur = bucket.get(id); if (cur) merge(cur, item); }
      }
    }
  }

  /**
   * Push mode: resyncs over REST, then follows the event stream, emitting only readings whose value changed.
   * Reconnects with exponential backoff (and a full resync) forever until unsubscribed. Never throws or emits error text.
   */
  subscribe(emit: (r: Reading) => void): () => void {
    let stopped = false; let abort: (() => void) | undefined; let timer: ReturnType<typeof setTimeout> | undefined;
    const last = new Map<string, string>();
    const flush = () => {
      for (const r of this.project(this.now())) {
        const sig = JSON.stringify([r.value, r.unit]);
        if (last.get(r.metric) !== sig) { last.set(r.metric, sig); emit(r); }
      }
    };
    let backoff = this.baseMs;
    const wait = (ms: number) => new Promise<void>((res) => { timer = setTimeout(res, ms); });
    const loop = async () => {
      while (!stopped) {
        try {
          let ready = false; const queue: unknown[] = []; let buf = "";
          const handle = (frame: unknown) => { if (ready) { this.apply(frame); flush(); } else queue.push(frame); };
          const r = this.request("/eventstream/clip/v2", (res) => {
            res.setEncoding("utf8");
            res.on("data", (chunk: string) => {
              buf += chunk;
              if (buf.length > MAX_SSE_BUFFER) { res.destroy(); return; }
              let i: number;
              while ((i = buf.search(/\r?\n\r?\n/)) >= 0) {
                const block = buf.slice(0, i); buf = buf.slice(i).replace(/^\r?\n\r?\n/, "");
                const dataLines = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart());
                if (!dataLines.length) continue;
                try { handle(JSON.parse(dataLines.join("\n"))); } catch { /* ignore malformed frame */ }
              }
            });
          }, "text/event-stream", this.idleMs);
          abort = r.abort;
          if (stopped) r.abort();
          // Connect first, then snapshot, so no change between the two is lost; queued frames replay on top.
          const sync = this.sync().then(() => { backoff = this.baseMs; ready = true; flush(); for (const f of queue.splice(0)) handle(f); });
          await Promise.race([sync, r.done]);
          await Promise.all([sync, r.done]);
        } catch { /* swallowed: error text can echo addresses; the next attempt resyncs */ }
        abort = undefined;
        if (stopped) break;
        await wait(backoff); backoff = Math.min(backoff * 2, this.maxMs);
      }
    };
    void loop();
    const stop = () => { stopped = true; clearTimeout(timer); timer = undefined; abort?.(); this.stops.delete(stop); };
    this.stops.add(stop);
    return stop;
  }

  /** One PUT. Resolves with a fixed message on any bridge-side failure; never echoes server text, the key or the address. */
  private put(type: Type, id: string, body: unknown): Promise<CommandResult> {
    const payload = Buffer.from(JSON.stringify(body));
    return new Promise((resolve) => {
      let settled = false;
      const done = (r: CommandResult) => { if (!settled) { settled = true; resolve(r); } };
      const req = https.request({
        agent: this.agent, method: "PUT", hostname: this.hostname, port: this.port, path: `/clip/v2/resource/${type}/${id}`, timeout: this.timeoutMs,
        headers: { "hue-application-key": this.o.appKey, Accept: "application/json", "Content-Type": "application/json", "Content-Length": payload.length },
      }, (res) => {
        const chunks: Buffer[] = []; let n = 0; let big = false;
        res.on("data", (c: Buffer) => { n += c.length; if (n > MAX_PUT_RESPONSE) { big = true; res.destroy(); } else chunks.push(c); });
        res.on("error", () => done({ ok: false, message: "bridge connection failed" }));
        res.on("close", () => {
          const code = res.statusCode ?? 0;
          if (big) return done({ ok: false, message: "bridge response too large" });
          if (code === 401 || code === 403) return done({ ok: false, message: "bridge rejected the application key" });
          if (code === 404) return done({ ok: false, message: "bridge does not know that resource" });
          if (code === 429) return done({ ok: false, message: "bridge is busy, try again shortly" });
          if (code < 200 || code >= 300) return done({ ok: false, message: "bridge reported an error" });
          try {
            const j = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { errors?: unknown };
            if (Array.isArray(j.errors) && j.errors.length > 0) return done({ ok: false, message: "bridge refused the change" });
          } catch { /* an empty or odd 2xx body counts as success: the status code is the contract */ }
          done({ ok: true });
        });
      });
      req.on("timeout", () => req.destroy(new Error("bridge timed out")));
      req.on("error", (e: NodeJS.ErrnoException) => done({ ok: false, message: e.message === "bridge timed out" ? "bridge timed out" : e.code && TLS_CODES.includes(e.code) ? "bridge certificate is not trusted" : "bridge unreachable" }));
      req.end(payload);
    });
  }

  private known(type: Type, id: string): Res | undefined { return this.state.get(type)?.get(id); }

  async execute(name: string, params: unknown): Promise<CommandResult> {
    if (this.o.commandsEnabled !== true || !this.commands) throw new Error("hue commands are not enabled for this adapter");
    const spec = this.commands[name];
    if (!spec) return REFUSED("unknown command");
    const parsed = spec.paramsSchema.safeParse(params);
    if (!parsed.success) return REFUSED("invalid params");
    if (this.state.size === 0) { try { await this.sync(); } catch (e) { return REFUSED(this.fail(e as NodeJS.ErrnoException).message.slice(0, 120)); } }
    const p = parsed.data as Record<string, unknown>;
    const lvl = (v: unknown) => (typeof v === "number" ? { dimming: { brightness: v } } : {});

    if (name === "scene.activate") {
      const id = p.sceneId as string;
      if (!this.known("scene", id)) return REFUSED("unknown scene id");
      const r = await this.put("scene", id, { recall: { action: "active" } });
      return r.ok ? { ok: true, message: "scene activated" } : r;
    }
    if (name === "group.set") {
      const id = p.id as string;
      let gid: string | undefined = this.known("grouped_light", id) ? id : undefined;
      if (!gid) {
        const g = this.known("room", id) ?? this.known("zone", id);
        const rid = (g?.services as Res[] | undefined)?.find((s) => s?.rtype === "grouped_light")?.rid;
        if (typeof rid === "string" && this.known("grouped_light", rid)) gid = rid;
      }
      if (!gid) return REFUSED("unknown group id");
      const body = { ...(typeof p.on === "boolean" ? { on: { on: p.on } } : {}), ...lvl(p.brightness) };
      const r = await this.put("grouped_light", gid, body);
      return r.ok ? { ok: true, message: "group updated" } : r;
    }
    // light.set
    let ids: string[];
    if (typeof p.id === "string") {
      if (!this.known("light", p.id)) return REFUSED("unknown light id");
      ids = [p.id];
    } else {
      const want = String(p.roomName);
      const rooms = [...(this.state.get("room")?.values() ?? [])].filter((r) => r.metadata?.name === want || safeName(String(r.metadata?.name ?? "")) === want);
      if (rooms.length === 0) return REFUSED("unknown room name");
      if (rooms.length > 1) return REFUSED("room name is ambiguous; use a light id");
      const devs = new Set<string>(((rooms[0]!.children ?? []) as Res[]).filter((c) => c.rtype === "device").map((c) => c.rid));
      ids = [...(this.state.get("light")?.values() ?? [])].filter((l) => devs.has(l.owner?.rid)).map((l) => l.id as string).sort();
      if (ids.length === 0) return REFUSED("room has no lights");
      if (ids.length > MAX_ROOM_LIGHTS) return REFUSED("room has too many lights; use group.set");
    }
    if (typeof p.colorTemp === "number") {
      for (const id of ids) {
        const ct = this.known("light", id)?.color_temperature as Res | undefined;
        if (!ct) return REFUSED("light does not support colour temperature");
        const lo = ct.mirek_schema?.mirek_minimum; const hi = ct.mirek_schema?.mirek_maximum;
        if ((typeof lo === "number" && p.colorTemp < lo) || (typeof hi === "number" && p.colorTemp > hi)) return REFUSED("colour temperature outside this light's range");
      }
    }
    const body = { ...(typeof p.on === "boolean" ? { on: { on: p.on } } : {}), ...lvl(p.brightness), ...(typeof p.colorTemp === "number" ? { color_temperature: { mirek: p.colorTemp } } : {}) };
    const rs = await Promise.all(ids.map((id) => this.put("light", id, body)));
    const bad = rs.filter((r) => !r.ok);
    if (bad.length === 0) return { ok: true, message: ids.length === 1 ? "light updated" : `${ids.length} lights updated` };
    return { ok: false, message: ids.length === 1 ? bad[0]!.message! : `${rs.length - bad.length} of ${rs.length} lights updated; ${bad[0]!.message}` };
  }

  close() { this.closed = true; for (const s of [...this.stops]) s(); this.agent.destroy(); }
}
