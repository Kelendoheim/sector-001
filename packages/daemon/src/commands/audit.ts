import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, openSync, readSync, statSync } from "node:fs";
import { dirname } from "node:path";

export interface AuditEntry {
  ts: number;
  event: "propose" | "confirm" | "reject" | "expire" | "execute";
  adapter: string;
  command: string;
  outcome: string;
  actor: string;
  id?: string;
  params?: unknown;
}
export type AuditInput = Omit<AuditEntry, "ts">;

const SECRET_KEY = /pass|secret|token|api[-_]?key|auth|cred|private|bearer|cookie|session/i;
const MAX_STR = 200;

export interface AuditOptions { now?: () => number; secrets?: string[] }

/**
 * Append-only JSONL audit trail (mode 0600). Params are sanitized before they touch disk:
 * secret-looking keys are redacted, known secret values are masked, long strings are cut.
 * The file is only ever opened for append; there is no rewrite or delete path.
 */
export class AuditLog {
  private readonly now: () => number;
  private secrets: string[];
  constructor(readonly path: string, o: AuditOptions = {}) {
    this.now = o.now ?? Date.now;
    this.secrets = (o.secrets ?? []).filter((s) => s.length >= 4);
  }
  addSecrets(list: string[]): void { this.secrets.push(...list.filter((s) => s.length >= 4)); }

  scrubString(s: string): string {
    let out = s;
    for (const sec of this.secrets) out = out.split(sec).join("[redacted]");
    return out.length > MAX_STR ? `${out.slice(0, MAX_STR)}…` : out;
  }
  sanitize(v: unknown, depth = 0): unknown {
    if (typeof v === "string") return this.scrubString(v);
    if (v === null || typeof v === "number" || typeof v === "boolean" || v === undefined) return v;
    if (depth >= 4) return "[truncated]";
    if (Array.isArray(v)) return v.slice(0, 20).map((x) => this.sanitize(x, depth + 1));
    if (typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>).slice(0, 40)) out[k] = SECRET_KEY.test(k) ? "[redacted]" : this.sanitize(val, depth + 1);
      return out;
    }
    return String(typeof v);
  }

  append(e: AuditInput): AuditEntry {
    const entry: AuditEntry = {
      ts: this.now(), event: e.event, adapter: this.scrubString(e.adapter), command: this.scrubString(e.command), outcome: this.scrubString(e.outcome), actor: this.scrubString(e.actor),
      ...(e.id ? { id: this.scrubString(e.id) } : {}),
      ...(e.params !== undefined ? { params: this.sanitize(e.params) } : {}),
    };
    const fresh = !existsSync(this.path);
    if (fresh) mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    appendFileSync(this.path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    if (fresh) chmodSync(this.path, 0o600);
    return entry;
  }

  /** Newest first. `limit` is clamped to 1..500; only the file tail is read. */
  tail(limit: number): AuditEntry[] {
    const n = Math.min(500, Math.max(1, Math.floor(limit) || 1));
    if (!existsSync(this.path)) return [];
    const size = statSync(this.path).size;
    const want = Math.min(size, 1_048_576);
    const buf = Buffer.alloc(want);
    const fd = openSync(this.path, "r");
    try { readSync(fd, buf, 0, want, size - want); } finally { closeSync(fd); }
    let lines = buf.toString("utf8").split("\n").filter(Boolean);
    if (size > want) lines = lines.slice(1); // first line may be cut
    const out: AuditEntry[] = [];
    for (let i = lines.length - 1; i >= 0 && out.length < n; i--) { try { out.push(JSON.parse(lines[i]!) as AuditEntry); } catch { /* skip torn line */ } }
    return out;
  }
}
