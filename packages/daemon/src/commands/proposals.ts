import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type StoredStatus = "pending" | "executing" | "executed" | "failed" | "rejected" | "expired";

/** Everything needed to honour a proposal after a restart. Params are the validated, frozen ones (already sanitised for size by the schema). */
export interface StoredProposal {
  id: string; adapter: string; command: string; params: unknown; paramsHash: string; actor: string;
  createdAt: number; expiresAt: number; status: StoredStatus; summary: string;
  result?: { ok: boolean; message?: string };
}

export interface LoadResult { proposals: StoredProposal[]; corrupt?: string }

/**
 * Small JSON file (mode 0600) holding the proposal table. Writes are atomic (temp file + rename), so a crash leaves
 * either the old or the new table. A file that cannot be parsed is moved aside, never silently overwritten.
 */
export class ProposalStore {
  constructor(readonly path: string, private readonly now: () => number = Date.now) {}

  load(): LoadResult {
    if (!existsSync(this.path)) return { proposals: [] };
    try {
      const j = JSON.parse(readFileSync(this.path, "utf8")) as { v?: number; proposals?: unknown };
      if (j.v !== 1 || !Array.isArray(j.proposals)) throw new Error("bad shape");
      const ok = j.proposals.filter((x): x is StoredProposal => !!x && typeof x === "object" && typeof (x as StoredProposal).id === "string" && typeof (x as StoredProposal).adapter === "string"
        && typeof (x as StoredProposal).command === "string" && typeof (x as StoredProposal).paramsHash === "string" && typeof (x as StoredProposal).expiresAt === "number" && typeof (x as StoredProposal).status === "string");
      return { proposals: ok };
    } catch {
      const aside = `${this.path}.corrupt-${this.now()}`;
      try { renameSync(this.path, aside); chmodSync(aside, 0o600); } catch { /* best effort */ }
      return { proposals: [], corrupt: aside };
    }
  }

  /** Throws on failure: callers that need durability (before executing) must handle it. */
  save(list: StoredProposal[]): void {
    const dir = dirname(this.path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify({ v: 1, proposals: list }), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.path);
  }
}
