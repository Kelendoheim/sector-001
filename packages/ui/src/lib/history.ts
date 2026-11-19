import { useEffect, useRef, useState } from "react";
import type { Reading } from "@sector-001/core";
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

const BATCH_MAX = 50; // matches the daemon cap on /api/history/batch

/** Many series in as few requests as the daemon cap allows. Keys are `source|metric`. Failed chunks are skipped. */
export async function fetchHistoryBatch(o: { keys: string[]; since: number; limit?: number; token?: string; fetchImpl?: typeof fetch }): Promise<Map<string, number[]>> {
  const out = new Map<string, number[]>();
  for (let i = 0; i < o.keys.length; i += BATCH_MAX) {
    const chunk = o.keys.slice(i, i + BATCH_MAX);
    const q = `series=${encodeURIComponent(chunk.join(","))}&since=${o.since}${o.limit ? `&limit=${o.limit}` : ""}`;
    try {
      const res = await (o.fetchImpl ?? fetch)(`/api/history/batch?${q}`, { headers: o.token ? { authorization: `Bearer ${o.token}` } : {} });
      if (!res.ok) continue;
      const j = (await res.json()) as { series?: Record<string, { points?: Array<[number, number]> }> };
      for (const [k, v] of Object.entries(j.series ?? {})) out.set(k, (v.points ?? []).map((p) => p[1]));
    } catch { /* history is best-effort */ }
  }
  return out;
}

export interface PrefillOptions { windowMs?: number; fetchImpl?: typeof fetch; filter?: (r: Reading) => boolean }

const readToken = () => {
  try { return new URLSearchParams(location.search).get("token") ?? localStorage.getItem("sector-token") ?? undefined; } catch { return undefined; }
};

/**
 * Prefill for sparklines. Call once per dashboard with the stream state, then render
 * `merged(key, live)` instead of `live`. Each numeric series is requested once, on first sight,
 * and all series first seen in the same render go out in one batched request.
 */
export function useHistoryPrefill(state: State, o: PrefillOptions = {}) {
  const { windowMs = 3_600_000, fetchImpl, filter } = o;
  const [stored, setStored] = useState<Map<string, number[]>>(new Map());
  const requested = useRef(new Set<string>());
  useEffect(() => {
    const fresh: string[] = [];
    for (const r of state.readings.values()) {
      const k = key(r);
      if (typeof r.value !== "number" || requested.current.has(k) || (filter && !filter(r))) continue;
      requested.current.add(k); fresh.push(k);
    }
    if (fresh.length === 0) return;
    void fetchHistoryBatch({ keys: fresh, since: Date.now() - windowMs, limit: HISTORY, token: readToken(), fetchImpl }).then((got) => {
      if (got.size) setStored((m) => { const n = new Map(m); for (const [k, v] of got) n.set(k, v); return n; });
    });
  }, [state.readings, windowMs, fetchImpl, filter]);
  return { merged: (k: string, live: number[]) => mergeHistory(stored.get(k) ?? [], live) };
}
