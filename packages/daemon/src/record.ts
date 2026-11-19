import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Adapter } from "@sector-001/core";
import type { Config } from "./config.js";
import { redact } from "./doctor.js";
import { collectSecrets, scrub } from "./scrub.js";

export const RECORD_NOTICE = "Scrubbed capture from a real poll. Automated scrubbing is best-effort: REVIEW EVERY LINE by hand before committing or sharing.";

export function parseRecordArgs(args: string[]): { id: string; out?: string } {
  let id: string | undefined; let out: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") continue;
    if (a === "--out") out = args[++i];
    else if (a.startsWith("--out=")) out = a.slice(6);
    else if (a.startsWith("--")) throw new Error(`unknown option ${a}`);
    else id ??= a;
  }
  if (!id || out === "") throw new Error("usage: bridge record <adapterId> [--out dir]");
  return out ? { id, out } : { id };
}

export interface RecordOptions { outDir: string; now?: () => Date; timeoutMs?: number }

/** One unguarded poll, scrubbed, written to <outDir>/<id>-<timestamp>.json (mode 0600). Writes nothing on failure. */
export async function recordAdapter(a: Adapter, cfg: Config, o: RecordOptions): Promise<{ file: string; count: number; stats: Record<string, number> }> {
  if (!a.poll) throw new Error(`adapter "${a.id}" has no poll(); only pull-style adapters can be recorded`);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let readings;
  try {
    const timeout = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error("timed out")), o.timeoutMs ?? 15000); });
    readings = await Promise.race([a.poll(), timeout]);
  } catch (e) {
    // Deliberately no `cause`: the original error can carry secrets that redact() scrubs from the message.
    // eslint-disable-next-line preserve-caught-error
    throw new Error(redact((e as Error).message));
  } finally { clearTimeout(timer); }
  const now = (o.now ?? (() => new Date()))();
  const doc = { notice: RECORD_NOTICE, scrubbed: true, capturedAt: now.toISOString(), adapter: { id: a.id, kind: a.kind }, readings };
  // Scrub the adapter id too: it is user-chosen. Keep kind (a fixed vocabulary).
  const { value, stats } = scrub(doc, { secrets: collectSecrets(cfg).filter((s) => s !== a.kind && s !== a.id) });
  const safe = value as typeof doc;
  safe.notice = RECORD_NOTICE; safe.adapter = { id: a.id, kind: a.kind };
  mkdirSync(o.outDir, { recursive: true });
  const file = join(o.outDir, `${a.id.replace(/[^A-Za-z0-9_-]/g, "_")}-${now.toISOString().replace(/[:.]/g, "-")}.json`);
  writeFileSync(file, JSON.stringify(safe, null, 2) + "\n", { mode: 0o600 });
  return { file, count: readings.length, stats };
}
