import type { Adapter, Reading } from "@sector-001/core";
import { isBareHost, lanGet } from "./lan-http.js";

export interface SamsungTvOptions { id: string; host: string; port?: number; timeoutMs?: number; now?: () => number }

/**
 * Samsung Tizen TV, read-only. One unauthenticated GET /api/v2/ (device info). No pairing, no WebSocket, no commands.
 * Emits only online, power state and a coarse model class; never the name, IP, MAC, serial or model string.
 */
export class SamsungTvAdapter implements Adapter {
  readonly kind = "samsung-tv";
  readonly id: string;
  private readonly host: string; private readonly port: number; private readonly timeoutMs: number; private readonly now: () => number;

  constructor(o: SamsungTvOptions) {
    this.id = o.id;
    if (!o.host) throw new Error("Samsung TV needs a host (the TV's LAN address, e.g. host: 192.168.1.60)");
    if (!isBareHost(o.host)) throw new Error("Samsung TV host must be a bare host or IP address, without http:// or a path");
    this.host = o.host; this.port = o.port ?? 8001; this.timeoutMs = o.timeoutMs ?? 4000; this.now = o.now ?? Date.now;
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
