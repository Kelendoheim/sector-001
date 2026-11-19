import type { State } from "./store.js";

export interface NanoleafView { online?: boolean; on?: boolean; brightness?: number; ct?: number; effect?: string; panels?: number }

/** Nanoleaf readings (nanoleaf.*), or undefined when no Nanoleaf adapter has reported. */
export function selectNanoleaf(s: State): NanoleafView | undefined {
  const v: NanoleafView = {}; let any = false;
  for (const r of s.readings.values()) {
    const m = /^nanoleaf\.(online|on|brightness|ct|effect|panels)$/.exec(r.metric);
    if (!m) continue;
    any = true; const n = typeof r.value === "number" ? r.value : undefined;
    switch (m[1]) {
      case "online": v.online = r.value === true; break;
      case "on": v.on = r.value === true; break;
      case "brightness": v.brightness = n; break;
      case "ct": v.ct = n; break;
      case "effect": v.effect = typeof r.value === "string" ? r.value : undefined; break;
      default: v.panels = n;
    }
  }
  return any ? v : undefined;
}
