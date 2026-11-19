import type { State } from "./store.js";

export interface ConsumableView { name: string; label: string; pct: number }
export interface RoborockView {
  id: string; needsLogin: boolean; loginMessage?: string;
  state?: string; battery?: number; charging?: boolean; error?: number; areaM2?: number; durationS?: number; ageS?: number;
  consumables: ConsumableView[];
}

const LABELS: Record<string, string> = { main_brush: "Main brush", side_brush: "Side brush", filter: "Filter", sensor: "Sensors", strainer: "Strainer", cleaning_brush: "Cleaning brush" };
export const consumableLabel = (name: string) => LABELS[name] ?? name.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
/** "device_offline" -> "device offline". Values are already restricted to [a-z0-9_] by the daemon; rendered as text only. */
export const stateLabel = (s: string) => s.replace(/_/g, " ");

/** Roborock readings (roborock.*), one entry per adapter source; undefined when none has reported. Scalars only. */
export function selectRoborock(s: State): RoborockView[] | undefined {
  const by = new Map<string, RoborockView>();
  for (const r of s.readings.values()) {
    const m = /^roborock\.(needs_login|state|battery|charging|error|clean_area|clean_duration_s|data_age_s|consumable\.([a-z0-9_]+)_pct)$/.exec(r.metric);
    if (!m) continue;
    const v = by.get(r.source) ?? { id: r.source, needsLogin: false, consumables: [] };
    const n = typeof r.value === "number" ? r.value : undefined;
    switch (m[1]) {
      case "needs_login": v.needsLogin = r.value === true; v.loginMessage = r.value === true ? r.tags?.message : undefined; break;
      case "state": v.state = typeof r.value === "string" ? r.value : undefined; break;
      case "battery": v.battery = n; break;
      case "charging": v.charging = r.value === true; break;
      case "error": v.error = n; break;
      case "clean_area": v.areaM2 = n; break;
      case "clean_duration_s": v.durationS = n; break;
      case "data_age_s": v.ageS = n; break;
      default: if (m[2] && n !== undefined) v.consumables.push({ name: m[2], label: consumableLabel(m[2]), pct: n });
    }
    by.set(r.source, v);
  }
  for (const v of by.values()) v.consumables.sort((a, b) => a.name.localeCompare(b.name));
  return by.size ? [...by.values()].sort((a, b) => a.id.localeCompare(b.id)) : undefined;
}

/** Seconds as "1h 5m" / "12m" / "40s". */
export function shortDuration(sec: number): string {
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
  return h ? `${h}h ${m}m` : m ? `${m}m` : `${Math.floor(sec)}s`;
}
