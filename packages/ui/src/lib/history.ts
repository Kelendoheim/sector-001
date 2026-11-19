import { useEffect, useState } from "react";
import { HISTORY, key, type State } from "./store.js";

/** Stored values first, then live ones; capped to the newest `limit`. */
export function mergeHistory(stored: number[], live: number[], limit = HISTORY): number[] {
  const all = [...stored, ...live];
  return all.length > limit ? all.slice(-limit) : all;
}

export async function fetchHistory(o: { source: string; metric: string; since: number; limit?: number; token?: string; fetchImpl?: typeof fetch }): Promise<number[]> {
  const q = `source=${encodeURIComponent(o.source)}&metric=${encodeURIComponent(o.metric)}&since=${o.since}${o.limit ? `&limit=${o.limit}` : ""}`;
  try {
    const res = await (o.fetchImpl ?? fetch)(`/api/history?${q}`, { headers: o.token ? { authorization: `Bearer ${o.token}` } : {} });
    if (!res.ok) return [];
    const j = (await res.json()) as { points?: Array<[number, number]> };
    return (j.points ?? []).map((p) => p[1]);
  } catch { return []; }
}

/**
 * Opt-in prefill for sparklines. Call once per dashboard with the stream state, then render
 * `merged(key, live)` instead of `live` (not yet wired into App; see docs). Fetches each series once, on first sight.
 */
export function useHistoryPrefill(state: State, windowMs = 3_600_000) {
  const [stored, setStored] = useState<Map<string, number[]>>(new Map());
  useEffect(() => {
    const token = new URLSearchParams(location.search).get("token") ?? localStorage.getItem("sector-token") ?? undefined;
    for (const r of state.readings.values()) {
      const k = key(r);
      if (typeof r.value !== "number" || stored.has(k)) continue;
      setStored((m) => new Map(m).set(k, []));
      void fetchHistory({ source: r.source, metric: r.metric, since: Date.now() - windowMs, limit: HISTORY, token }).then((v) => setStored((m) => new Map(m).set(k, v)));
    }
  }, [state.readings, stored, windowMs]);
  return { merged: (k: string, live: number[]) => mergeHistory(stored.get(k) ?? [], live) };
}
