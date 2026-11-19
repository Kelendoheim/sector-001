import type { Adapter } from "@sector-001/core";

export interface DoctorResult { id: string; kind: string; ok: boolean; metrics: number; sample: string[]; reason?: string; ms: number }

/** Strip anything that looks like a secret or URL credential from an error before it is shown. */
export function redact(msg: string): string {
  return msg
    // "Authorization: Bearer xyz", "Authorization: Basic xyz": redact the whole credential, scheme included
    .replace(/(authorization|proxy-authorization)\s*[=:]\s*(?:bearer|basic|token)?\s*\S+/gi, "$1=[redacted]")
    .replace(/\b(bearer)\s+\S+/gi, "$1 [redacted]")
    .replace(/((?:x-)?api[-_]?key|token|secret|password|passwd|cookie)\s*[=:]\s*\S+/gi, "$1=[redacted]")
    .replace(/\/\/[^\s/@]+:[^\s/@]+@/g, "//[redacted]@")
    .slice(0, 200);
}

export async function runDoctor(adapters: Adapter[], o: { timeoutMs?: number } = {}): Promise<DoctorResult[]> {
  const timeoutMs = o.timeoutMs ?? 8000;
  return Promise.all(adapters.map(async (a): Promise<DoctorResult> => {
    const t0 = Date.now();
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error("timed out")), timeoutMs); });
      await (a as { diagnose?: () => Promise<void> }).diagnose?.();
      const rs = await Promise.race([a.poll?.() ?? Promise.resolve([]), timeout]).finally(() => clearTimeout(timer));
      return { id: a.id, kind: a.kind, ok: true, metrics: rs.length, sample: rs.slice(0, 3).map((r) => r.metric), ms: Date.now() - t0 };
    } catch (e) {
      const m = (e as Error).message;
      return { id: a.id, kind: a.kind, ok: false, metrics: 0, sample: [], reason: m === "timed out" ? m : redact(m), ms: Date.now() - t0 };
    }
  }));
}

export function formatDoctor(results: DoctorResult[]): { text: string; allOk: boolean } {
  const lines = results.map((r) => r.ok
    ? `OK    ${r.id} (${r.kind})  ${r.metrics} metrics in ${r.ms}ms  e.g. ${r.sample.join(", ")}`
    : `FAIL  ${r.id} (${r.kind})  ${r.reason ?? "unknown error"}`);
  return { text: lines.join("\n") || "no adapters configured", allOk: results.every((r) => r.ok) };
}
