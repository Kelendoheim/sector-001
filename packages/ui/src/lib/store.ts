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
