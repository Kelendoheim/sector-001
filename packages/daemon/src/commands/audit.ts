import { createHash, createHmac } from "node:crypto";
import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname } from "node:path";

/** Constant `prev` of the very first record ever written. Public on purpose: it anchors nothing, it only marks "start of chain". */
export const GENESIS = createHash("sha256").update("sector-001 audit chain v1").digest("hex");
export const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
export const DEFAULT_KEEP = 5;

export interface AuditEntry {
  ts: number;
  event: "propose" | "confirm" | "reject" | "expire" | "execute" | "audit.integrity" | "proposal.restore";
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

export interface AuditOptions {
  now?: () => number; secrets?: string[];
  /** Rotate when the live file reaches this size (default 5 MB). */
  maxBytes?: number;
  /** Rotated files to keep: audit.log.1 .. audit.log.<keep> (default 5). */
  keep?: number;
  /** If set, the chain uses HMAC-SHA256 with this key, so rewriting it needs the key. */
  hmacKey?: string;
  warn?: (msg: string) => void;
}

export interface ChainBreak { file: string; line: number; reason: "malformed" | "unchained" | "hash_mismatch" | "prev_mismatch" }
export interface ChainResult {
  ok: boolean; brokenAt?: ChainBreak;
  /** Chained records seen. */
  records: number; legacy: number; files: number; mode: "sha256" | "hmac";
  /** True when the oldest retained file does not start at genesis (older files were rotated away): its head is unverifiable. */
  partial: boolean;
}

const mac = (key: string | undefined, text: string) => (key ? createHmac("sha256", key).update(text).digest("hex") : createHash("sha256").update(text).digest("hex"));
const H_SUFFIX = /,"h":"([0-9a-f]{64})"\}$/;

/** Files oldest first: audit.log.N ... audit.log.1, audit.log. Gaps are not skipped silently: a missing middle file shows up as a broken link. */
function chainFiles(path: string): string[] {
  const dir = dirname(path); const base = basename(path);
  const nums = existsSync(dir) ? readdirSync(dir).map((f) => (f.startsWith(`${base}.`) ? /^\d+$/.exec(f.slice(base.length + 1))?.[0] : undefined)).filter((x): x is string => !!x).map(Number).sort((x, y) => y - x) : [];
  const all = nums.map((n) => `${path}.${n}`);
  if (existsSync(path)) all.push(path);
  return all;
}

/**
 * Walks the whole chain (rotated files first). Detects edits, deleted, inserted, reordered and middle-truncated records.
 * It cannot detect truncation of the newest records or a complete rewrite by someone who can write the files
 * (unless an HMAC key is used and that key is not on the same machine as the attacker).
 */
export function verifyAuditChain(path: string, o: { hmacKey?: string } = {}): ChainResult {
  const key = o.hmacKey || undefined;
  const files = chainFiles(path);
  const res: ChainResult = { ok: true, records: 0, legacy: 0, files: files.length, mode: key ? "hmac" : "sha256", partial: false };
  let prevLine: string | undefined; let chained = false; let first = true;
  const breakAt = (file: string, line: number, reason: ChainBreak["reason"]): ChainResult => ({ ...res, ok: false, brokenAt: { file: basename(file), line, reason } });
  for (const f of files) {
    const text = readFileSync(f, "utf8");
    const lines = text.split("\n"); if (lines.at(-1) === "") lines.pop();
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!; const n = i + 1;
      let obj: Record<string, unknown>;
      try { const v: unknown = JSON.parse(line); if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(); obj = v as Record<string, unknown>; } catch { return breakAt(f, n, "malformed"); }
      const hasChain = typeof obj.prev === "string" && typeof obj.h === "string";
      if (!hasChain) {
        if (chained) return breakAt(f, n, "unchained");
        res.legacy++; prevLine = line; first = false; continue;
      }
      const m = H_SUFFIX.exec(line);
      if (!m) return breakAt(f, n, "malformed");
      if (mac(key, `${line.slice(0, m.index)}}`) !== m[1] || obj.h !== m[1]) return breakAt(f, n, "hash_mismatch");
      if (first) { if (obj.prev !== GENESIS) res.partial = true; }
      else if (prevLine === undefined || obj.prev !== (res.legacy && !chained ? mac(undefined, prevLine) : mac(key, prevLine))) return breakAt(f, n, "prev_mismatch");
      chained = true; first = false; res.records++; prevLine = line;
    }
  }
  return res;
}


/**
 * Append-only JSONL audit trail (mode 0600). Params are sanitized before they touch disk:
 * secret-looking keys are redacted, known secret values are masked, long strings are cut.
 * The file is only ever opened for append; there is no rewrite or delete path.
 */
export class AuditLog {
  private readonly now: () => number;
  private secrets: string[];
  private readonly maxBytes: number; private readonly keep: number; private readonly hmacKey: string | undefined;
  private readonly warn: (m: string) => void;
  constructor(readonly path: string, o: AuditOptions = {}) {
    this.now = o.now ?? Date.now;
    this.maxBytes = o.maxBytes ?? DEFAULT_MAX_BYTES; this.keep = Math.max(1, o.keep ?? DEFAULT_KEEP);
    this.hmacKey = o.hmacKey || undefined;
    this.warn = o.warn ?? ((m) => console.warn(m));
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
    this.write(entry);
    return entry;
  }

  /** Last complete-or-torn line of a file, and whether it ended with a newline. */
  private lastLine(file: string): { line: string; torn: boolean } | undefined {
    if (!existsSync(file)) return undefined;
    const size = statSync(file).size; if (size === 0) return undefined;
    const want = Math.min(size, 65_536); const buf = Buffer.alloc(want);
    const fd = openSync(file, "r");
    try { readSync(fd, buf, 0, want, size - want); } finally { closeSync(fd); }
    const txt = buf.toString("utf8"); const torn = !txt.endsWith("\n");
    const parts = txt.split("\n").filter(Boolean);
    return parts.length ? { line: parts.at(-1)!, torn } : undefined;
  }

  private rotate(): void {
    rmSync(`${this.path}.${this.keep}`, { force: true });
    for (let i = this.keep - 1; i >= 1; i--) if (existsSync(`${this.path}.${i}`)) renameSync(`${this.path}.${i}`, `${this.path}.${i + 1}`);
    renameSync(this.path, `${this.path}.1`);
  }

  /** Chain, rotate and append. The hash of the previous line is read from disk each time, so a restart (or a rotation) just continues. */
  private write(entry: AuditEntry): void {
    if (!existsSync(dirname(this.path))) mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    if (existsSync(this.path) && statSync(this.path).size >= this.maxBytes) this.rotate();
    const last = this.lastLine(this.path) ?? this.lastLine(`${this.path}.1`);
    const legacy = last ? !H_SUFFIX.test(last.line) : false;
    const prev = last ? mac(legacy ? undefined : this.hmacKey, last.line) : GENESIS;
    const body = JSON.stringify({ ...entry, prev });
    const line = `${body.slice(0, -1)},"h":"${mac(this.hmacKey, body)}"}`;
    const fresh = !existsSync(this.path);
    const lead = !fresh && this.lastLine(this.path)?.torn ? "\n" : "";
    appendFileSync(this.path, `${lead}${line}\n`, { mode: 0o600 });
    if (fresh || (statSync(this.path).mode & 0o777) !== 0o600) chmodSync(this.path, 0o600);
  }

  verify(): ChainResult { return verifyAuditChain(this.path, { hmacKey: this.hmacKey }); }

  /**
   * Startup check. A broken chain logs a warning and records ONE `audit.integrity` entry (not one per restart for the same break); it never throws.
   */
  checkIntegrity(): ChainResult {
    let r: ChainResult;
    try { r = this.verify(); } catch (e) { this.warn(`[audit] could not verify the audit chain: ${(e as Error).message}`); return { ok: false, records: 0, legacy: 0, files: 0, mode: this.hmacKey ? "hmac" : "sha256", partial: false }; }
    if (r.ok) return r;
    const b = r.brokenAt!;
    const outcome = `broken:${b.file}:${b.line}:${b.reason}`;
    this.warn(`[audit] WARNING: audit chain broken at ${b.file} line ${b.line} (${b.reason}). The log may have been edited, truncated or reordered. Run: pnpm run bridge audit-verify`);
    if (!this.tail(500).some((e) => e.event === "audit.integrity" && e.outcome === outcome)) this.append({ event: "audit.integrity", adapter: "audit", command: "verify", outcome, actor: "system" });
    return r;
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
