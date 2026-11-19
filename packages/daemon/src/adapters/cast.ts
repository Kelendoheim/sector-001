import type { Adapter, Reading } from "@sector-001/core";
import { isBareHost, lanGet } from "./lan-http.js";

export interface CastDevice { host: string; label: string; port?: number }
export interface CastOptions { id: string; devices: CastDevice[]; timeoutMs?: number; now?: () => number }

const safeLabel = (n: string) => n.replace(/[^A-Za-z0-9_-]/g, "-");

/**
 * Google Cast devices (Chromecast, Nest Hub), read-only, static host list.
 * Uses only the unauthenticated HTTP endpoints on port 8008 (GET). No CastV2/TLS session, so no app, volume or media info.
 * The metric key is the user's own label; the device's real name, IP, MAC, SSID and UDN are never emitted.
 */
export class CastAdapter implements Adapter {
  readonly kind = "cast";
  readonly id: string;
  private readonly devices: Array<Required<CastDevice> & { key: string }>;
  private readonly timeoutMs: number; private readonly now: () => number;

  constructor(o: CastOptions) {
    this.id = o.id;
    if (!Array.isArray(o.devices) || o.devices.length === 0) throw new Error("Cast needs devices: a list of { host, label }, e.g. devices: [{ host: 192.168.1.50, label: Living room }]");
    const used = new Map<string, number>();
    this.devices = o.devices.map((d) => {
      if (!d || typeof d.host !== "string" || !isBareHost(d.host) || typeof d.label !== "string" || !d.label.trim()) throw new Error("each Cast device needs a bare host and a label (devices: [{ host, label }])");
      const base = safeLabel(d.label.trim()); const n = (used.get(base) ?? 0) + 1; used.set(base, n);
      return { host: d.host, label: d.label, port: d.port ?? 8008, key: n === 1 ? base : `${base}-${n}` };
    });
    this.timeoutMs = o.timeoutMs ?? 4000; this.now = o.now ?? Date.now;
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
