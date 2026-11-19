import https from "node:https";
import type { Adapter, Reading } from "@sector-001/core";
import { infraRequest, parseJson, round1 } from "./infra-http.js";

export interface ProxmoxOptions {
  id: string; baseUrl: string;
  /** API token id, `USER@REALM!TOKENID` (e.g. monitor@pve!sector). Not secret. */
  tokenId: string;
  /** API token secret (UUID), from ${ENV}. */
  tokenSecret: string;
  /** PEM of the node's certificate (preferred: PVE ships a self-signed cert on :8006). */
  ca?: string; insecureTls?: boolean;
  timeoutMs?: number; now?: () => number;
}

interface PveNode { node: string; status?: string; cpu?: number; mem?: number; maxmem?: number; uptime?: number }
interface PveStatus { cpu?: number; memory?: { used?: number; total?: number }; uptime?: number }
interface PveResource { type?: string; vmid?: number; name?: string; node?: string; status?: string; template?: number; storage?: string; disk?: number; maxdisk?: number }

const safe = (n: string) => n.replace(/[^A-Za-z0-9_-]/g, "-");
const pct = (used?: number, total?: number) => (typeof used === "number" && typeof total === "number" && total > 0 ? round1((used / total) * 100) : undefined);

/**
 * Proxmox VE read-only adapter (API token, GET only). Needs a token with PVEAuditor on /. Guest names are the user's
 * own and are emitted as metric names; no IPs, MACs, config or console endpoints are ever requested.
 */
export class ProxmoxAdapter implements Adapter {
  readonly kind = "proxmox";
  readonly id: string;
  private readonly url: URL;
  private readonly agent: https.Agent;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private knownGuests = new Set<string>();

  constructor(private readonly o: ProxmoxOptions) {
    this.id = o.id; this.url = new URL(o.baseUrl);
    if (this.url.protocol !== "https:") throw new Error("Proxmox baseUrl must use https; the API token is never sent over plain http");
    if (!/^[^@!\s]+@[^@!\s]+![^@!\s]+$/.test(o.tokenId)) throw new Error("Proxmox tokenId must look like USER@REALM!TOKENID");
    if (!o.tokenSecret) throw new Error("Proxmox token secret is empty");
    this.now = o.now ?? Date.now; this.timeoutMs = o.timeoutMs ?? 8000;
    this.agent = new https.Agent({ ca: o.ca, rejectUnauthorized: !o.insecureTls, keepAlive: true, ...(o.ca ? { checkServerIdentity: () => undefined } : {}) });
  }

  private async get<T>(path: string): Promise<T> {
    const r = await infraRequest({
      url: this.url, method: "GET", path: `/api2/json${path}`, agent: this.agent, timeoutMs: this.timeoutMs, label: "Proxmox",
      headers: { Authorization: `PVEAPIToken=${this.o.tokenId}=${this.o.tokenSecret}` },
    });
    if (r.status === 401 || r.status === 403) throw new Error("Proxmox rejected the API token (check the token id/secret and that it has PVEAuditor)");
    if (r.status !== 200) throw new Error(`Proxmox returned HTTP ${r.status} for ${path.replace(/\/nodes\/[^/]+/, "/nodes/:node").split("?")[0]}`);
    return parseJson<{ data: T }>(r.body, "Proxmox").data;
  }

  async poll(): Promise<Reading[]> {
    const at = this.now(); const out: Reading[] = [];
    const push = (metric: string, value: number | string, unit?: string) => out.push({ source: this.id, metric: `proxmox.${metric}`, value, ...(unit ? { unit } : {}), at });

    const [nodes, guestsAll, storageAll] = await Promise.all([
      this.get<PveNode[]>("/nodes"), this.get<PveResource[]>("/cluster/resources?type=vm"), this.get<PveResource[]>("/cluster/resources?type=storage"),
    ]);

    const online = nodes.filter((n) => n.status === "online");
    push("nodes.online", online.length); push("nodes.offline", nodes.length - online.length);
    const stats = await Promise.all(online.map(async (n) => [n.node, await this.get<PveStatus>(`/nodes/${encodeURIComponent(n.node)}/status`).catch(() => null)] as const));
    const statusOf = new Map(stats);
    for (const n of nodes) {
      const name = safe(n.node);
      push(`node.${name}.state`, n.status === "online" ? "up" : "down");
      if (n.status !== "online") continue;
      const s = statusOf.get(n.node);
      const cpu = typeof s?.cpu === "number" ? s.cpu : n.cpu;
      const mem = pct(s?.memory?.used, s?.memory?.total) ?? pct(n.mem, n.maxmem);
      const up = typeof s?.uptime === "number" ? s.uptime : n.uptime;
      if (typeof cpu === "number") push(`node.${name}.cpu.used_pct`, round1(cpu * 100), "%");
      if (mem !== undefined) push(`node.${name}.memory.used_pct`, mem, "%");
      if (typeof up === "number") push(`node.${name}.uptime_s`, up, "s");
    }

    const guests = guestsAll.filter((g) => !g.template && typeof g.vmid === "number");
    push("guests.running", guests.filter((g) => g.status === "running").length);
    push("guests.stopped", guests.filter((g) => g.status !== "running").length);
    const counts = new Map<string, number>();
    for (const g of guests) { const b = safe(g.name ?? String(g.vmid)); counts.set(b, (counts.get(b) ?? 0) + 1); }
    const seenG = new Set<string>();
    for (const g of guests) {
      const b = safe(g.name ?? String(g.vmid)); const n = (counts.get(b) ?? 0) > 1 ? `${b}-${g.vmid}` : b;
      seenG.add(n); push(`guest.${n}.state`, g.status === "running" ? "running" : "stopped");
    }
    for (const n of this.knownGuests) if (!seenG.has(n)) push(`guest.${n}.state`, "gone");
    this.knownGuests = seenG;

    // Shared storage appears once per node in /cluster/resources; keep the highest use per storage name.
    const st = new Map<string, number>();
    for (const s of storageAll) {
      const p = pct(s.disk, s.maxdisk); if (p === undefined || !s.storage) continue;
      const k = safe(s.storage); st.set(k, Math.max(st.get(k) ?? 0, p));
    }
    for (const [k, p] of st) push(`storage.${k}.used_pct`, p, "%");
    return out;
  }

  close() { this.agent.destroy(); }
}
