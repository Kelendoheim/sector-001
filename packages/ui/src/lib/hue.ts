import type { State } from "./store.js";

export interface HueRoom { name: string; total?: number; on?: number; unreachable?: number; brightness?: number }
export interface HueView {
  lightsTotal?: number; lightsOn?: number; unreachable?: number;
  rooms: HueRoom[];
  sensors: Array<{ name: string; temperature?: number; motion?: boolean }>;
  batteries: Array<{ name: string; pct: number }>;
  offlineLights: string[];
}

/** Hue readings (hue.*) from the read-only adapter, or undefined when no Hue adapter has reported. */
export function selectHue(s: State): HueView | undefined {
  const v: HueView = { rooms: [], sensors: [], batteries: [], offlineLights: [] }; let any = false;
  const rooms = new Map<string, HueRoom>(); const sensors = new Map<string, { name: string; temperature?: number; motion?: boolean }>();
  for (const r of s.readings.values()) {
    if (!r.metric.startsWith("hue.")) continue;
    const n = typeof r.value === "number" ? r.value : undefined;
    let m = /^hue\.lights\.(total|on|unreachable)$/.exec(r.metric);
    if (m) { any = true; if (m[1] === "total") v.lightsTotal = n; else if (m[1] === "on") v.lightsOn = n; else v.unreachable = n; continue; }
    m = /^hue\.room\.(.+)\.(lights_total|lights_on|lights_unreachable|brightness_avg)$/.exec(r.metric);
    if (m) {
      any = true; const x = rooms.get(m[1]!) ?? { name: m[1]! };
      if (m[2] === "lights_total") x.total = n; else if (m[2] === "lights_on") x.on = n; else if (m[2] === "lights_unreachable") x.unreachable = n; else x.brightness = n;
      rooms.set(m[1]!, x); continue;
    }
    m = /^hue\.sensor\.(.+)\.(temperature_c|motion)$/.exec(r.metric);
    if (m) {
      any = true; const x = sensors.get(m[1]!) ?? { name: m[1]! };
      if (m[2] === "motion") x.motion = r.value === true; else x.temperature = n;
      sensors.set(m[1]!, x); continue;
    }
    m = /^hue\.device\.(.+)\.battery_pct$/.exec(r.metric);
    if (m && n !== undefined) { any = true; v.batteries.push({ name: m[1]!, pct: n }); continue; }
    m = /^hue\.light\.(.+)\.reachable$/.exec(r.metric);
    if (m) { any = true; if (r.value === false) v.offlineLights.push(m[1]!); }
  }
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
  v.rooms = [...rooms.values()].sort(byName); v.sensors = [...sensors.values()].sort(byName);
  v.batteries.sort(byName); v.offlineLights.sort();
  return any ? v : undefined;
}
