import type { State } from "./store.js";

export interface PiholeView { id: string; queries?: number; blockedPct?: number; blocking?: boolean; gravity?: number; clientsActive?: number; clientsTotal?: number }

/** Pi-hole readings (pihole.*), one entry per adapter source; undefined when none has reported. Aggregates only. */
export function selectPihole(s: State): PiholeView[] | undefined {
  const by = new Map<string, PiholeView>();
  for (const r of s.readings.values()) {
    const m = /^pihole\.(queries_today|blocked_pct|blocking|gravity_domains|clients\.active|clients\.total)$/.exec(r.metric);
    if (!m) continue;
    const v = by.get(r.source) ?? { id: r.source };
    const n = typeof r.value === "number" ? r.value : undefined;
    switch (m[1]) {
      case "queries_today": v.queries = n; break; case "blocked_pct": v.blockedPct = n; break;
      case "blocking": v.blocking = r.value === true; break; case "gravity_domains": v.gravity = n; break;
      case "clients.active": v.clientsActive = n; break; default: v.clientsTotal = n;
    }
    by.set(r.source, v);
  }
  return by.size ? [...by.values()].sort((a, b) => a.id.localeCompare(b.id)) : undefined;
}

export interface PveNodeView { name: string; state: string; cpu?: number; memory?: number; uptimeS?: number }
export interface PveGuestView { name: string; state: string }
export interface PveStorageView { name: string; used: number }
export interface ProxmoxView { nodes: PveNodeView[]; guests: PveGuestView[]; storage: PveStorageView[]; running?: number; stopped?: number }

/** Proxmox readings (proxmox.*); undefined when none has reported. Vanished guests ("gone") are dropped. */
export function selectProxmox(s: State): ProxmoxView | undefined {
  const nodes = new Map<string, PveNodeView>(); const guests: PveGuestView[] = []; const storage: PveStorageView[] = [];
  let running: number | undefined; let stopped: number | undefined; let any = false;
  for (const r of s.readings.values()) {
    if (!r.metric.startsWith("proxmox.")) continue;
    any = true;
    let m = /^proxmox\.node\.(.+?)\.(state|cpu\.used_pct|memory\.used_pct|uptime_s)$/.exec(r.metric);
    if (m) {
      const n = nodes.get(m[1]!) ?? { name: m[1]!, state: "unknown" };
      if (m[2] === "state") n.state = String(r.value);
      else if (typeof r.value === "number") { if (m[2] === "cpu.used_pct") n.cpu = r.value; else if (m[2] === "memory.used_pct") n.memory = r.value; else n.uptimeS = r.value; }
      nodes.set(m[1]!, n); continue;
    }
    m = /^proxmox\.guest\.(.+)\.state$/.exec(r.metric);
    if (m) { if (r.value !== "gone") guests.push({ name: m[1]!, state: String(r.value) }); continue; }
    m = /^proxmox\.storage\.(.+)\.used_pct$/.exec(r.metric);
    if (m && typeof r.value === "number") { storage.push({ name: m[1]!, used: r.value }); continue; }
    if (r.metric === "proxmox.guests.running" && typeof r.value === "number") running = r.value;
    if (r.metric === "proxmox.guests.stopped" && typeof r.value === "number") stopped = r.value;
  }
  const by = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, undefined, { numeric: true });
  return any ? { nodes: [...nodes.values()].sort(by), guests: guests.sort(by), storage: storage.sort(by), running, stopped } : undefined;
}

/** Seconds as "1d 1h", "1h 1m" or "2m". */
export function humanUptime(sec: number): string {
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
}
