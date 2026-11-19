import { z } from "zod";
import type { Adapter, CommandResult, CommandSpec, Reading } from "@sector-001/core";
import { isBareHost, lanGet } from "./lan-http.js";
import { CastError, CastSession } from "./castv2.js";

/** `port` is the HTTP info port (8008); `controlPort` is the CastV2 TLS port (8009), used only by opt-in commands. */
export interface CastDevice { host: string; label: string; port?: number; controlPort?: number }
export interface CastOptions {
  id: string; devices: CastDevice[]; timeoutMs?: number; now?: () => number;
  /** Declare cast.* commands. Without it the adapter is provably read-only (no `commands`, no `execute`). */
  commandsEnabled?: boolean;
}

const safeLabel = (n: string) => n.replace(/[^A-Za-z0-9_-]/g, "-");

/**
 * Google Cast devices (Chromecast, Nest Hub), read-only, static host list.
 * Polling uses only the unauthenticated HTTP endpoints on port 8008 (GET): no app, volume or media info.
 * Opt-in commands (volume, mute, stop) open a short CastV2 session (TLS 8009) per command; see castv2.ts. Devices are addressed by label.
 * The metric key is the user's own label; the device's real name, IP, MAC, SSID and UDN are never emitted.
 */
export class CastAdapter implements Adapter {
  readonly kind = "cast";
  readonly id: string;
  private readonly devices: Array<Required<Omit<CastDevice, "controlPort">> & { controlPort: number; key: string }>;
  /** Assigned only when commands are enabled in config. */
  readonly commands?: Readonly<Record<string, CommandSpec>>;
  private readonly timeoutMs: number; private readonly now: () => number;

  constructor(o: CastOptions) {
    this.id = o.id;
    if (!Array.isArray(o.devices) || o.devices.length === 0) throw new Error("Cast needs devices: a list of { host, label }, e.g. devices: [{ host: 192.168.1.50, label: Living room }]");
    const used = new Map<string, number>();
    this.devices = o.devices.map((d) => {
      if (!d || typeof d.host !== "string" || !isBareHost(d.host) || typeof d.label !== "string" || !d.label.trim()) throw new Error("each Cast device needs a bare host and a label (devices: [{ host, label }])");
      const base = safeLabel(d.label.trim()); const n = (used.get(base) ?? 0) + 1; used.set(base, n);
      return { host: d.host, label: d.label, port: d.port ?? 8008, controlPort: d.controlPort ?? 8009, key: n === 1 ? base : `${base}-${n}` };
    });
    this.timeoutMs = o.timeoutMs ?? 4000; this.now = o.now ?? Date.now;
    if (o.commandsEnabled) {
      const keys = this.devices.map((d) => d.key) as [string, ...string[]];
      const device = z.enum(keys);
      const spec = (name: string, description: string, paramsSchema: z.ZodType, risk: CommandSpec["risk"]): CommandSpec => ({ name, description, paramsSchema, physical: true, risk });
      this.commands = {
        "cast.set-volume": spec("cast.set-volume", "Set a Cast device's volume (0-1)", z.object({ device, level: z.number().min(0).max(1) }).strict(), "low"),
        "cast.mute": spec("cast.mute", "Mute or unmute a Cast device", z.object({ device, muted: z.boolean() }).strict(), "low"),
        "cast.stop": spec("cast.stop", "Stop the app running on a Cast device", z.object({ device }).strict(), "low"),
      };
    }
  }

  /** `device` is the label key shown in readings (the label with unsafe characters replaced by -). */
  async execute(name: string, params: unknown): Promise<CommandResult> {
    const spec = this.commands?.[name];
    if (!spec) return { ok: false, message: "unknown command" };
    const p = spec.paramsSchema.safeParse(params);
    if (!p.success) return { ok: false, message: "invalid params" };
    const q = p.data as { device: string; level?: number; muted?: boolean };
    const d = this.devices.find((x) => x.key === q.device);
    if (!d) return { ok: false, message: "unknown device" };
    let sess: CastSession | undefined;
    try {
      sess = await CastSession.open({ host: d.host, port: d.controlPort, timeoutMs: this.timeoutMs });
      sess.virtualConnect();
      if (name === "cast.set-volume") { await sess.request({ type: "SET_VOLUME", volume: { level: q.level } }); return { ok: true, message: `volume set to ${q.level}` }; }
      if (name === "cast.mute") { await sess.request({ type: "SET_VOLUME", volume: { muted: q.muted } }); return { ok: true, message: q.muted ? "muted" : "unmuted" }; }
      const st = await sess.request({ type: "GET_STATUS" });
      const apps = (st.status as { applications?: Array<{ sessionId?: unknown }> } | undefined)?.applications;
      const sessionId = Array.isArray(apps) ? apps[0]?.sessionId : undefined;
      if (typeof sessionId !== "string" || !sessionId) return { ok: true, message: "nothing was running" };
      await sess.request({ type: "STOP", sessionId });
      return { ok: true, message: "stopped" };
    } catch (e) {
      const k = e instanceof CastError ? e.kind : "protocol";
      return { ok: false, message: k === "unreachable" ? "Cast device unreachable" : k === "timeout" ? "Cast device did not answer in time" : k === "closed" ? "Cast device closed the connection" : "Cast device sent an unexpected reply" };
    } finally { sess?.close(); }
  }

  private async one(d: CastOptions["devices"][number] & { port: number; key: string }, at: number): Promise<Reading[]> {
    const r = (metric: string, value: string | boolean): Reading => ({ source: this.id, metric: `cast.${d.key}.${metric}`, value, at });
    const info = await lanGet(d.host, d.port, "/setup/eureka_info?params=name,device_info,detail", this.timeoutMs);
    if (info.kind === "unreachable") return [r("online", false)];
    if (info.status === 200) {
      let model = "";
      try { model = String((JSON.parse(info.body) as { device_info?: { model_name?: unknown } }).device_info?.model_name ?? ""); } catch { /* treat as unknown model */ }
      return [r("online", true), r("type", /hub|display|home|speaker|audio/i.test(model) ? "hub" : "chromecast")];
    }
    // Some firmware hides eureka_info; the bare port still proves the device is up.
    const root = await lanGet(d.host, d.port, "/", this.timeoutMs);
    return root.kind === "ok" ? [r("online", true), r("type", "chromecast")] : [r("online", false)];
  }

  async poll(): Promise<Reading[]> {
    const at = this.now();
    return (await Promise.all(this.devices.map((d) => this.one(d, at)))).flat();
  }
}
