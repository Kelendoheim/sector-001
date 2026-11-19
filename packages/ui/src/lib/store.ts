import type { AlertEvent, Reading, ServerMessage } from "@sector-001/core";

export const HISTORY = 60;
export const key = (r: Pick<Reading, "source" | "metric">) => `${r.source}|${r.metric}`;
const alertKey = (a: AlertEvent) => `${a.ruleId}|${a.source}|${a.metric}`;

export interface State {
  connected: boolean;
  mode: "demo" | "live" | null;
  readings: Map<string, Reading>;
  history: Map<string, number[]>;
  alerts: AlertEvent[];              // newest first
  active: Map<string, AlertEvent>;   // currently firing, keyed by rule+source+metric
}
export const initialState: State = { connected: false, mode: null, readings: new Map(), history: new Map(), alerts: [], active: new Map() };

export type Action = ServerMessage | { type: "connection"; connected: boolean };

function pushHistory(h: Map<string, number[]>, r: Reading): Map<string, number[]> {
  if (typeof r.value !== "number") return h;
  const next = new Map(h);
  const arr = [...(next.get(key(r)) ?? []), r.value];
  next.set(key(r), arr.length > HISTORY ? arr.slice(-HISTORY) : arr);
  return next;
}

function applyAlert(active: Map<string, AlertEvent>, a: AlertEvent): Map<string, AlertEvent> {
  const next = new Map(active);
  if (a.state === "firing") next.set(alertKey(a), a); else next.delete(alertKey(a));
  return next;
}

export function reduce(s: State, a: Action): State {
  switch (a.type) {
    case "connection": return { ...s, connected: a.connected };
    case "hello": return { ...s, mode: a.mode };
    case "snapshot": {
      let history = new Map<string, number[]>();
      const readings = new Map<string, Reading>();
      for (const r of a.readings) { readings.set(key(r), r); history = pushHistory(history, r); }
      let active = new Map<string, AlertEvent>();
      for (const al of a.alerts) active = applyAlert(active, al);
      return { ...s, readings, history, alerts: [...a.alerts].reverse(), active };
    }
    case "reading": {
      const readings = new Map(s.readings); readings.set(key(a.reading), a.reading);
      return { ...s, readings, history: pushHistory(s.history, a.reading) };
    }
    case "command": return s; // command events are consumed by lib/commands.ts, not the telemetry store
    case "alert": return { ...s, alerts: [a.alert, ...s.alerts].slice(0, 100), active: applyAlert(s.active, a.alert) };
  }
}

export interface ContainerView { name: string; source: string; state: string }
export interface AdapterView { id: string; up: boolean }

export function selectContainers(s: State): ContainerView[] {
  const out: ContainerView[] = [];
  for (const r of s.readings.values()) {
    const m = /^docker\.container\.(.+)\.state$/.exec(r.metric);
    if (m && r.value !== "gone") out.push({ name: m[1]!, source: r.source, state: String(r.value) });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function selectAdapters(s: State): AdapterView[] {
  const out: AdapterView[] = [];
  for (const r of s.readings.values()) if (r.metric === "adapter.up") out.push({ id: r.source, up: r.value === true });
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

export interface NetDevice { name: string; state: string; cpu?: number; rx?: number; tx?: number }
export interface NetworkView {
  devices: NetDevice[];
  clients: { total?: number; wired?: number; wireless?: number; guest?: number };
  updatable?: number; version?: string;
}

export function selectNetwork(s: State): NetworkView {
  const by = new Map<string, NetDevice>();
  const clients: NetworkView["clients"] = {}; let updatable: number | undefined; let version: string | undefined;
  for (const r of s.readings.values()) {
    if (!r.metric.startsWith("unifi.")) continue;
    const m = /^unifi\.device\.(.+?)\.(state|cpu\.used_pct|uplink\.rx_mbps|uplink\.tx_mbps)$/.exec(r.metric);
    if (m) {
      const d = by.get(m[1]!) ?? { name: m[1]!, state: "unknown" };
      if (m[2] === "state") d.state = String(r.value);
      else if (typeof r.value === "number") { if (m[2] === "cpu.used_pct") d.cpu = r.value; else if (m[2] === "uplink.rx_mbps") d.rx = r.value; else d.tx = r.value; }
      by.set(m[1]!, d); continue;
    }
    const c = /^unifi\.clients\.(total|wired|wireless|guest)$/.exec(r.metric);
    if (c && typeof r.value === "number") clients[c[1] as keyof NetworkView["clients"]] = r.value;
    if (r.metric === "unifi.devices.updatable" && typeof r.value === "number") updatable = r.value;
    if (r.metric === "unifi.controller.version") version = String(r.value);
  }
  const devices = [...by.values()].filter((d) => d.state !== "gone").sort((a, b) => a.name.localeCompare(b.name));
  return { devices, clients, updatable, version };
}

export interface MediaView {
  tv?: { online: boolean; power?: string; modelClass?: string };
  cast: Array<{ name: string; online: boolean; type?: string }>;
}

export function selectMedia(s: State): MediaView {
  let tv: MediaView["tv"];
  const by = new Map<string, { name: string; online: boolean; type?: string }>();
  for (const r of s.readings.values()) {
    if (r.metric === "tv.online") tv = { ...tv, online: r.value === true };
    else if (r.metric === "tv.power") tv = { online: false, ...tv, power: String(r.value) };
    else if (r.metric === "tv.model_class") tv = { online: false, ...tv, modelClass: String(r.value) };
    const m = /^cast\.(.+)\.(online|type)$/.exec(r.metric);
    if (!m) continue;
    const d = by.get(m[1]!) ?? { name: m[1]!, online: false };
    if (m[2] === "online") d.online = r.value === true; else d.type = String(r.value);
    by.set(m[1]!, d);
  }
  const cast = [...by.values()].sort((a, b) => a.name.localeCompare(b.name));
  return tv ? { tv, cast } : { cast };
}
export interface IrrigationView {
  online?: boolean; zonesActive?: number; rainDelay?: number; rainSensor?: boolean;
  zones: Array<{ n: number; running: boolean }>;
}

/** Rain Bird readings, or undefined when no Rain Bird adapter has reported. */
export function selectIrrigation(s: State): IrrigationView | undefined {
  const v: IrrigationView = { zones: [] }; let any = false;
  for (const r of s.readings.values()) {
    const m = /^rainbird\.(online|zones\.active|rain_delay|rain_sensor|zone\.(\d+)\.running)$/.exec(r.metric);
    if (!m || typeof r.value !== "number") continue;
    any = true;
    if (m[2]) v.zones.push({ n: Number(m[2]), running: r.value === 1 });
    else if (m[1] === "online") v.online = r.value === 1;
    else if (m[1] === "zones.active") v.zonesActive = r.value;
    else if (m[1] === "rain_delay") v.rainDelay = r.value;
    else if (m[1] === "rain_sensor") v.rainSensor = r.value === 1;
  }
  v.zones.sort((a, b) => a.n - b.n);
  return any ? v : undefined;
}
export interface CookView { n: number; source: string; internal?: number; ambient?: number; target?: number; state: string; remaining?: number; progress?: number; reached: boolean }

/** MEATER probes currently reported by the adapter. Empty when none is active (or all are gone). */
export function selectCooks(s: State): CookView[] {
  const by = new Map<number, CookView>();
  for (const r of s.readings.values()) {
    const m = /^meater\.probe\.(\d+)\.(internal_c|ambient_c|target_c|cook_state|remaining_s|target_reached)$/.exec(r.metric);
    if (!m) continue;
    const n = Number(m[1]); const c = by.get(n) ?? { n, source: r.source, state: "none", reached: false };
    const num = typeof r.value === "number" ? r.value : undefined;
    switch (m[2]) {
      case "internal_c": c.internal = num; break; case "ambient_c": c.ambient = num; break; case "target_c": c.target = num; break;
      case "remaining_s": c.remaining = num; break; case "cook_state": c.state = String(r.value); break; default: c.reached = r.value === true;
    }
    by.set(n, c);
  }
  return [...by.values()].filter((c) => c.state !== "gone").map((c) => ({ ...c, progress: c.internal !== undefined && c.target ? Math.max(0, Math.min(100, Math.round((c.internal / c.target) * 100))) : undefined })).sort((a, b) => a.n - b.n);
}
export interface LitterBoxView { id: string; online: boolean; status?: string; waste?: number; litter?: number; cycles?: number; lastCleanAgeS?: number }

/** Litter-Robot readings (litterrobot.*), one entry per adapter source. Only the safe metrics the adapter emits. */
export function selectLitterRobot(s: State): LitterBoxView[] {
  const by = new Map<string, LitterBoxView>();
  for (const r of s.readings.values()) {
    const m = /^litterrobot\.(online|status|waste_pct|litter_pct|cycles_since_empty|last_clean_age_s)$/.exec(r.metric);
    if (!m) continue;
    const v = by.get(r.source) ?? { id: r.source, online: false };
    const n = typeof r.value === "number" ? r.value : undefined;
    switch (m[1]) {
      case "online": v.online = r.value === true; break;
      case "status": v.status = String(r.value); break;
      case "waste_pct": v.waste = n; break;
      case "litter_pct": v.litter = n; break;
      case "cycles_since_empty": v.cycles = n; break;
      case "last_clean_age_s": v.lastCleanAgeS = n; break;
    }
    by.set(r.source, v);
  }
  return [...by.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export interface NodeView { id: string; cpu?: number; memory?: number; disk?: number; container?: string; sources: string[] }

export function selectNodes(s: State): NodeView[] {
  const by = new Map<string, NodeView>();
  for (const r of s.readings.values()) {
    const m = /^([A-Za-z][\w-]*)\.(cpu|memory|disk|container)\.(?:used_pct|state)$/.exec(r.metric);
    if (m?.[1] === "docker") continue;
    if (!m) continue;
    const id = m[1]!; const v = by.get(id) ?? { id, sources: [] };
    if (!v.sources.includes(r.source)) v.sources.push(r.source);
    if (m[2] === "container") v.container = String(r.value);
    else if (typeof r.value === "number") v[m[2] as "cpu" | "memory" | "disk"] = r.value;
    by.set(id, v);
  }
  return [...by.values()].sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
}
