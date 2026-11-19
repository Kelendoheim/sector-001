import type { Adapter, Reading } from "@sector-001/core";

/** Start push streams for every adapter that has subscribe(). Returns one function that stops them all. */
export function startSubscriptions(adapters: Adapter[], ingest: (r: Reading) => void): () => void {
  const unsubs = adapters.flatMap((ad) => {
    if (!ad.subscribe) return [];
    try { return [ad.subscribe(ingest)]; } catch (e) { console.error(`[${ad.id}] subscribe failed: ${(e as Error).message}`); return []; }
  });
  return () => { for (const u of unsubs) { try { u(); } catch { /* ignore */ } } };
}
