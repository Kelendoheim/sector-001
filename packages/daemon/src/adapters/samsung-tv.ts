import { createSocket } from "node:dgram";
import { z } from "zod";
import WebSocket from "ws";
import type { Adapter, CommandResult, CommandSpec, Reading } from "@sector-001/core";
import { isBareHost, lanGet } from "./lan-http.js";

/** The only keys the adapter will ever send. `tv.key` takes the short name on the left. */
export const TV_KEYS = {
  power: "KEY_POWER", volup: "KEY_VOLUP", voldown: "KEY_VOLDOWN", mute: "KEY_MUTE", home: "KEY_HOME", return: "KEY_RETURN",
  up: "KEY_UP", down: "KEY_DOWN", left: "KEY_LEFT", right: "KEY_RIGHT", enter: "KEY_ENTER",
  play: "KEY_PLAY", pause: "KEY_PAUSE", stop: "KEY_STOP", chup: "KEY_CHUP", chdown: "KEY_CHDOWN", source: "KEY_SOURCE",
} as const;
export type TvKeyName = keyof typeof TV_KEYS;
const KEY_NAMES = Object.keys(TV_KEYS) as [TvKeyName, ...TvKeyName[]];

const MAC_RE = /^[0-9A-Fa-f]{2}([:-][0-9A-Fa-f]{2}){5}$/;
/** Wake-on-LAN magic packet: 6 x 0xFF then the MAC 16 times. */
export function magicPacket(mac: string): Buffer {
  if (!MAC_RE.test(mac)) throw new Error("invalid MAC address");
  const m = Buffer.from(mac.replace(/[:-]/g, ""), "hex");
  return Buffer.concat([Buffer.alloc(6, 0xff), ...Array.from({ length: 16 }, () => m)]);
}

/** Fixed, token-free failure text. Raw socket/server text is never surfaced (it can echo the URL and its token). */
class TvError extends Error {}
const E = {
  unreachable: "TV unreachable (is it on, with network standby enabled?)",
  cert: "TV certificate is not trusted (set caFile or insecureTls: true for the TV's self-signed cert)",
  unauthorized: "TV refused the pairing token (re-pair with `pnpm run bridge tv-pair <host>` and update SAMSUNG_TV_TOKEN)",
  timeout: "TV did not answer in time",
  closed: "TV closed the connection",
} as const;
const CERT_CODES = new Set(["DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "CERT_HAS_EXPIRED", "ERR_TLS_CERT_ALTNAME_INVALID", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY"]);

export interface TvTls { ca?: string; insecureTls?: boolean }
export interface SamsungTvOptions extends TvTls {
  id: string; host: string; port?: number; timeoutMs?: number; now?: () => number;
  /** Declare tv.* commands. Without it the adapter is provably read-only (no `commands`, no `execute`). */
  commandsEnabled?: boolean;
  /** Remote-control (TLS WebSocket) port, default 8002. */
  controlPort?: number;
  /** Token from the first approved connection, from SAMSUNG_TV_TOKEN in .env. Required for commands. */
  token?: string;
  /** TV MAC for Wake-on-LAN (tv.power-on). */
  mac?: string;
  /** WoL broadcast address (default 255.255.255.255) and UDP port (default 9). */
  broadcast?: string; wolPort?: number;
  appName?: string; keyGapMs?: number;
}

const appNameB64 = (n: string) => Buffer.from(n).toString("base64");

/** Opens the remote channel; resolves with the ms.channel.connect data once the TV accepts. */
function openChannel(o: { host: string; port: number; token?: string; appName: string; timeoutMs: number } & TvTls): Promise<{ ws: WebSocket; token?: string }> {
  return new Promise((resolve, reject) => {
    let done = false;
    const q = `name=${encodeURIComponent(appNameB64(o.appName))}${o.token ? `&token=${encodeURIComponent(o.token)}` : ""}`;
    const ws = new WebSocket(`wss://${o.host}:${o.port}/api/v2/channels/samsung.remote.control?${q}`, {
      rejectUnauthorized: !o.insecureTls, ca: o.ca, perMessageDeflate: false, handshakeTimeout: o.timeoutMs,
      ...(o.ca ? { checkServerIdentity: (() => undefined) as unknown as () => boolean } : {}),
    });
    const finish = (err?: TvError, val?: { ws: WebSocket; token?: string }) => {
      if (done) return; done = true; clearTimeout(timer);
      if (err) { try { ws.terminate(); } catch { /* ignore */ } reject(err); } else resolve(val!);
    };
    const timer = setTimeout(() => finish(new TvError(E.timeout)), o.timeoutMs);
    ws.on("message", (d) => {
      let m: { event?: unknown; data?: { token?: unknown } } = {};
      try { m = JSON.parse(String(d)); } catch { return; }
      if (m.event === "ms.channel.connect") finish(undefined, { ws, token: typeof m.data?.token === "string" ? m.data.token : undefined });
      else if (m.event === "ms.channel.unauthorized" || m.event === "ms.channel.timeOut") finish(new TvError(E.unauthorized));
    });
    ws.on("unexpected-response", () => finish(new TvError(E.unreachable)));
    ws.on("error", (e: NodeJS.ErrnoException) => finish(new TvError(e.code && CERT_CODES.has(e.code) ? E.cert : E.unreachable)));
    ws.on("close", () => finish(new TvError(E.closed)));
  });
}

/** One-time pairing: connect without a token, the TV shows an on-screen prompt, and the approved connection returns a token. */
export async function pairSamsungTv(o: { host: string; port?: number; appName?: string; timeoutMs?: number } & TvTls): Promise<string> {
  const { ws, token } = await openChannel({ host: o.host, port: o.port ?? 8002, appName: o.appName ?? "Sector 001", timeoutMs: o.timeoutMs ?? 60_000, ca: o.ca, insecureTls: o.insecureTls });
  ws.close();
  if (!token) throw new Error("TV connected but returned no token (some firmware only issues tokens on port 8002 with the prompt accepted)");
  return token;
}

/**
 * Samsung Tizen TV. Polling is one unauthenticated GET /api/v2/ (device info), read-only.
 * Opt-in commands (only declared when `commandsEnabled`): allow-listed remote keys over the paired TLS WebSocket, and Wake-on-LAN.
 * Emits only online, power state and a coarse model class; never the name, IP, MAC, serial or model string.
 */
export class SamsungTvAdapter implements Adapter {
  readonly kind = "samsung-tv";
  readonly id: string;
  /** Assigned only when commands are enabled in config. */
  readonly commands?: Readonly<Record<string, CommandSpec>>;
  private readonly cmd?: { token: string; mac?: string; controlPort: number; broadcast: string; wolPort: number; appName: string; keyGapMs: number } & TvTls;
  private readonly host: string; private readonly port: number; private readonly timeoutMs: number; private readonly now: () => number;

  constructor(o: SamsungTvOptions) {
    this.id = o.id;
    if (!o.host) throw new Error("Samsung TV needs a host (the TV's LAN address, e.g. host: 192.168.1.60)");
    if (!isBareHost(o.host)) throw new Error("Samsung TV host must be a bare host or IP address, without http:// or a path");
    this.host = o.host; this.port = o.port ?? 8001; this.timeoutMs = o.timeoutMs ?? 4000; this.now = o.now ?? Date.now;
    if (o.commandsEnabled) {
      if (!o.token) throw new Error("Samsung TV commands need a pairing token: run `pnpm run bridge tv-pair <host>`, put it in .env as SAMSUNG_TV_TOKEN and set token: \"${SAMSUNG_TV_TOKEN}\"");
      if (o.mac !== undefined && !MAC_RE.test(o.mac)) throw new Error("Samsung TV mac must look like AA:BB:CC:DD:EE:FF");
      this.cmd = { token: o.token, mac: o.mac, controlPort: o.controlPort ?? 8002, broadcast: o.broadcast ?? "255.255.255.255", wolPort: o.wolPort ?? 9, appName: o.appName ?? "Sector 001", keyGapMs: o.keyGapMs ?? 120, ca: o.ca, insecureTls: o.insecureTls };
      const keyNames = z.enum(KEY_NAMES);
      const spec = (name: string, description: string, paramsSchema: z.ZodType, risk: CommandSpec["risk"]): CommandSpec => ({ name, description, paramsSchema, physical: true, risk });
      this.commands = {
        "tv.key": spec("tv.key", "Send one allow-listed remote key to the TV", z.object({ key: keyNames }).strict(), "medium"),
        "tv.power-on": spec("tv.power-on", "Wake the TV with a Wake-on-LAN packet", z.object({}).strict(), "medium"),
        "tv.power-off": spec("tv.power-off", "Send KEY_POWER to switch the TV off", z.object({}).strict(), "medium"),
        "tv.volume": spec("tv.volume", "Step the TV volume up or down (1-10 steps)", z.object({ direction: z.enum(["up", "down"]), steps: z.number().int().min(1).max(10).default(1) }).strict(), "low"),
      };
    }
  }

  async execute(name: string, params: unknown): Promise<CommandResult> {
    const c = this.cmd; const spec = this.commands?.[name];
    if (!c || !spec) return { ok: false, message: "unknown command" };
    const p = spec.paramsSchema.safeParse(params);
    if (!p.success) return { ok: false, message: "invalid params" };
    try {
      switch (name) {
        case "tv.key": { const k = (p.data as { key: TvKeyName }).key; await this.sendKeys([TV_KEYS[k]]); return { ok: true, message: `sent ${TV_KEYS[k]}` }; }
        case "tv.power-off": await this.sendKeys([TV_KEYS.power]); return { ok: true, message: "sent KEY_POWER" };
        case "tv.volume": {
          const { direction, steps } = p.data as { direction: "up" | "down"; steps: number };
          await this.sendKeys(Array.from({ length: steps }, () => (direction === "up" ? TV_KEYS.volup : TV_KEYS.voldown)));
          return { ok: true, message: `volume ${direction} x${steps}` };
        }
        case "tv.power-on": {
          if (!c.mac) return { ok: false, message: "no mac configured for Wake-on-LAN" };
          await this.wake(c.mac); return { ok: true, message: "wake packet sent (the TV may take several seconds)" };
        }
        default: return { ok: false, message: "unknown command" };
      }
    } catch (e) {
      return { ok: false, message: e instanceof TvError ? e.message : "TV command failed" };
    }
  }

  private async sendKeys(keys: string[]): Promise<void> {
    const c = this.cmd!;
    const { ws } = await openChannel({ host: this.host, port: c.controlPort, token: c.token, appName: c.appName, timeoutMs: this.timeoutMs, ca: c.ca, insecureTls: c.insecureTls });
    try {
      for (let i = 0; i < keys.length; i++) {
        if (i > 0) await new Promise((r) => setTimeout(r, c.keyGapMs));
        const frame = JSON.stringify({ method: "ms.remote.control", params: { Cmd: "Click", DataOfCmd: keys[i], Option: "false", TypeOfRemote: "SendRemoteKey" } });
        await new Promise<void>((res, rej) => ws.send(frame, (err) => (err ? rej(new TvError(E.closed)) : res())));
      }
      await new Promise<void>((res) => { const t = setTimeout(() => { ws.terminate(); res(); }, 1000); ws.once("close", () => { clearTimeout(t); res(); }); ws.close(); });
    } finally { try { ws.terminate(); } catch { /* ignore */ } }
  }

  private wake(mac: string): Promise<void> {
    const c = this.cmd!; const pkt = magicPacket(mac);
    return new Promise((resolve, reject) => {
      const s = createSocket("udp4");
      s.once("error", () => { s.close(); reject(new TvError("could not send the Wake-on-LAN packet")); });
      s.bind(0, () => {
        try { s.setBroadcast(true); } catch { /* loopback targets do not need it */ }
        s.send(pkt, c.wolPort, c.broadcast, (err) => { s.close(); err ? reject(new TvError("could not send the Wake-on-LAN packet")) : resolve(); });
      });
    });
  }

  async poll(): Promise<Reading[]> {
    const at = this.now();
    const r = (metric: string, value: string | boolean): Reading => ({ source: this.id, metric, value, at });
    const res = await lanGet(this.host, this.port, "/api/v2/", this.timeoutMs);
    // A TV in deep standby or unplugged does not answer: that is a normal state, not an error.
    if (res.kind === "unreachable") return [r("tv.online", false), r("tv.power", "off")];
    let info: { device?: { PowerState?: unknown; FrameTVSupport?: unknown } } | undefined;
    try { info = res.status === 200 ? JSON.parse(res.body) : undefined; } catch { info = undefined; }
    if (!info || typeof info !== "object" || !info.device) {
      throw new Error("host answered on port 8001 but is not a Samsung Smart TV API (2016+ Tizen models only; check the host address and that the TV's network standby is on)");
    }
    const ps = String(info.device.PowerState ?? "on").toLowerCase();
    const power = ps === "standby" ? "standby" : ps === "off" ? "off" : "on";
    const klass = String(info.device.FrameTVSupport).toLowerCase() === "true" ? "frame" : "tv";
    return [r("tv.online", true), r("tv.power", power), r("tv.model_class", klass)];
  }
}
