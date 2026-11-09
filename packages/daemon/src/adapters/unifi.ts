import https from "node:https";
import type { Adapter, Reading } from "@sector-001/core";

export interface UnifiOptions {
  id: string; baseUrl: string; apiKey: string;
  /** Network app path prefix. UniFi OS consoles use /proxy/network/integration; standalone controllers use /integration. */
  basePath?: string;
  /** Site name, internal reference or id. Defaults to the first site. */
  site?: string;
  /** PEM of the console's certificate (preferred for self-signed consoles). */
  ca?: string;
  /** Last resort: skip certificate verification. Off by default. */
  insecureTls?: boolean;
  timeoutMs?: number; now?: () => number;
}

interface Page<T> { offset: number; limit: number; count: number; totalCount: number; data: T[] }
interface Device { id: string; name?: string; state?: string; firmwareUpdatable?: boolean }
interface Client { type?: string; access?: { type?: string } }
interface Stats { cpuUtilizationPct?: number; memoryUtilizationPct?: number; uptimeSec?: number; uplink?: { rxRateBps?: number; txRateBps?: number } }
interface Site { id: string; name?: string; internalReference?: string }

const round1 = (n: number) => Math.round(n * 10) / 10;
export const safeName = (n: string) => n.replace(/[^A-Za-z0-9_-]/g, "-");

/**
 * UniFi Network Integration API (official, local). Strictly read-only: GET only.
 * Never emits client names, IPs or MACs; only counts. Device names are the user's own gear and are emitted.
 */
export class UnifiAdapter implements Adapter {
  readonly kind = "unifi";
  readonly id: string;
  private readonly url: URL;
  private readonly agent: https.Agent;
  private readonly basePath: string;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private siteId: string | undefined;
  private known = new Set<string>();

  constructor(private readonly o: UnifiOptions) {
    this.id = o.id;
    this.url = new URL(o.baseUrl);
    if (this.url.protocol !== "https:") throw new Error("UniFi baseUrl must use https; the API key is never sent over plain http");
    if (!o.apiKey) throw new Error("UniFi apiKey is empty");
    this.basePath = o.basePath ?? "/proxy/network/integration";
    this.now = o.now ?? Date.now; this.timeoutMs = o.timeoutMs ?? 8000;
    // With a pinned cert, trust is "this exact certificate", so the name check is skipped (consoles usually present CN=unifi.local, not their IP).
    // The chain is still verified against the pinned cert, so any other certificate is rejected.
    this.agent = new https.Agent({ ca: o.ca, rejectUnauthorized: !o.insecureTls, keepAlive: true, ...(o.ca ? { checkServerIdentity: () => undefined } : {}) });
  }

  private get<T>(path: string, query: Record<string, string | number> = {}): Promise<T> {
    const qs = new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)])).toString();
    return new Promise((resolve, reject) => {
      const req = https.request({
        agent: this.agent, method: "GET", hostname: this.url.hostname, port: this.url.port || 443,
        path: `${this.basePath}${path}${qs ? "?" + qs : ""}`, timeout: this.timeoutMs,
        headers: { "X-API-KEY": this.o.apiKey, Accept: "application/json" },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          if (res.statusCode === 401 || res.statusCode === 403) return reject(new Error("console rejected the API key (check it exists and has Network read access)"));
          if (res.statusCode !== 200) return reject(new Error(`console returned HTTP ${res.statusCode} for ${path.replace(/[0-9a-f-]{8,}/g, ":id")}`));
          try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as T); } catch { reject(new Error("console returned invalid JSON")); }
        });
      });
      req.on("timeout", () => req.destroy(new Error("console timed out")));
      req.on("error", (e: NodeJS.ErrnoException) => {
        const tlsCodes = ["DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "CERT_HAS_EXPIRED", "ERR_TLS_CERT_ALTNAME_INVALID", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY"];
        reject(e.code && tlsCodes.includes(e.code) ? new Error(`console certificate is not trusted (${e.code}); pin it with: pnpm run pin-cert <host>`) : e);
      });
      req.end();
    });
  }

  private async all<T>(path: string): Promise<T[]> {
    const out: T[] = []; let offset = 0;
    for (;;) {
      const p = await this.get<Page<T>>(path, { offset, limit: 200 });
      out.push(...p.data);
      offset += p.count;
      if (p.count === 0 || offset >= p.totalCount) return out;
    }
  }

  private async resolveSite(): Promise<string> {
    if (this.siteId) return this.siteId;
    const sites = await this.all<Site>("/v1/sites");
    const want = this.o.site;
    const hit = want ? sites.find((s) => s.id === want || s.internalReference === want || s.name === want) : sites[0];
    if (!hit) throw new Error(want ? `site "${want}" not found on the console` : "console reports no sites");
    return (this.siteId = hit.id);
  }

  async poll(): Promise<Reading[]> {
    const at = this.now(); const out: Reading[] = [];
    const push = (metric: string, value: number | string, unit?: string) =>
      out.push({ source: this.id, metric: `unifi.${metric}`, value, ...(unit ? { unit } : {}), at });

    const site = await this.resolveSite();
    const [info, devices, clients] = await Promise.all([
      this.get<{ applicationVersion?: string }>("/v1/info").catch(() => ({}) as { applicationVersion?: string }),
      this.all<Device>(`/v1/sites/${site}/devices`),
      this.all<Client>(`/v1/sites/${site}/clients`),
    ]);
    if (info.applicationVersion) push("controller.version", info.applicationVersion);

    const online = devices.filter((d) => d.state === "ONLINE");
    push("devices.total", devices.length); push("devices.online", online.length);
    push("devices.offline", devices.length - online.length);
    push("devices.updatable", devices.filter((d) => d.firmwareUpdatable).length);

    // Stable, unique metric names even when two devices share a name.
    const counts = new Map<string, number>();
    for (const d of devices) counts.set(safeName(d.name ?? d.id), (counts.get(safeName(d.name ?? d.id)) ?? 0) + 1);
    const nameOf = (d: Device) => { const base = safeName(d.name ?? d.id); return (counts.get(base) ?? 0) > 1 ? `${base}-${d.id.slice(0, 4)}` : base; };

    const seen = new Set<string>();
    const stats = await Promise.all(online.map(async (d) => [d, await this.get<Stats>(`/v1/sites/${site}/devices/${d.id}/statistics/latest`).catch(() => null)] as const));
    const statsById = new Map(stats.map(([d, s]) => [d.id, s]));
    for (const d of devices) {
      const n = nameOf(d); seen.add(n);
      push(`device.${n}.state`, d.state === "ONLINE" ? "up" : "down");
      const s = statsById.get(d.id);
      if (s) {
        if (typeof s.cpuUtilizationPct === "number") push(`device.${n}.cpu.used_pct`, round1(s.cpuUtilizationPct), "%");
        if (typeof s.memoryUtilizationPct === "number") push(`device.${n}.memory.used_pct`, round1(s.memoryUtilizationPct), "%");
        if (typeof s.uplink?.rxRateBps === "number") push(`device.${n}.uplink.rx_mbps`, round1(s.uplink.rxRateBps / 1e6), "Mbps");
        if (typeof s.uplink?.txRateBps === "number") push(`device.${n}.uplink.tx_mbps`, round1(s.uplink.txRateBps / 1e6), "Mbps");
      }
    }
    for (const n of this.known) if (!seen.has(n)) push(`device.${n}.state`, "gone");
    this.known = seen;

    push("clients.total", clients.length);
    push("clients.wired", clients.filter((c) => c.type === "WIRED").length);
    push("clients.wireless", clients.filter((c) => c.type === "WIRELESS").length);
    push("clients.guest", clients.filter((c) => c.access?.type === "GUEST").length);
    return out;
  }

  close() { this.agent.destroy(); }
}
