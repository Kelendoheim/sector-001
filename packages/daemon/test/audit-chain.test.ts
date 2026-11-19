import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, createHmac } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditLog, GENESIS, verifyAuditChain } from "../src/commands/audit.js";

let dir: string; let path: string; let now: number;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "chain-")); path = join(dir, "data", "audit.log"); now = 1_000; });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const mk = (o: ConstructorParameters<typeof AuditLog>[1] = {}) => new AuditLog(path, { now: () => ++now, ...o });
const fill = (log: AuditLog, n: number) => { for (let i = 0; i < n; i++) log.append({ event: "propose", adapter: "sim", command: "ping", outcome: "ok", actor: "ab12cd34", id: `id-${i}`, params: { i } }); };
const rd = (p = path) => readFileSync(p, "utf8").split("\n").filter(Boolean);
const wr = (lines: string[], p = path) => writeFileSync(p, lines.join("\n") + "\n");

describe("hash chain format", () => {
  it("links each line to the sha256 of the previous full line; first links to the genesis constant", () => {
    fill(mk(), 3);
    const [a, b, c] = rd().map((l) => JSON.parse(l) as { prev: string; h: string });
    const lines = rd();
    expect(a!.prev).toBe(GENESIS);
    expect(b!.prev).toBe(sha(lines[0]!));
    expect(c!.prev).toBe(sha(lines[1]!));
    expect(a!.h).toMatch(/^[0-9a-f]{64}$/);
    expect(new Set([a!.h, b!.h, c!.h]).size).toBe(3);
  });
  it("verifies a clean log and counts records", () => {
    fill(mk(), 5);
    expect(verifyAuditChain(path)).toMatchObject({ ok: true, records: 5, partial: false, mode: "sha256" });
  });
  it("an empty or missing log verifies", () => {
    expect(verifyAuditChain(path)).toMatchObject({ ok: true, records: 0 });
  });
  it("continues the chain after a restart (new instance)", () => {
    fill(mk(), 2); fill(mk(), 2);
    expect(verifyAuditChain(path)).toMatchObject({ ok: true, records: 4 });
  });
  it("tail() still returns entries newest first", () => {
    fill(mk(), 3);
    expect(mk().tail(2).map((e) => e.id)).toEqual(["id-2", "id-1"]);
  });
  it("keeps mode 0600", () => { fill(mk(), 2); expect(statSync(path).mode & 0o777).toBe(0o600); });
  it("tightens a looser existing file to 0600 on the next append", () => { fill(mk(), 1); chmodSync(path, 0o644); fill(mk(), 1); expect(statSync(path).mode & 0o777).toBe(0o600); });
  it("repairs a torn last line (no newline) by starting a new line, and verification flags the torn line", () => {
    fill(mk(), 2);
    writeFileSync(path, readFileSync(path, "utf8") + '{"ts":5,"ev');
    fill(mk(), 1);
    const r = verifyAuditChain(path);
    expect(r.ok).toBe(false); expect(r.brokenAt?.line).toBe(3);
  });
});

describe("tamper detection", () => {
  beforeEach(() => fill(mk(), 6));
  it("detects an edited line", () => {
    const l = rd(); l[2] = l[2]!.replace('"outcome":"ok"', '"outcome":"xx"'); wr(l);
    expect(verifyAuditChain(path)).toMatchObject({ ok: false, brokenAt: { line: 3 } });
  });
  it("detects an edit even if the attacker recomputes that line's own hash (next link breaks)", () => {
    const l = rd(); const o = JSON.parse(l[2]!) as Record<string, unknown>; delete o.h; o.outcome = "forged";
    const body = JSON.stringify(o); l[2] = body.slice(0, -1) + `,"h":"${sha(body)}"}`; wr(l);
    expect(verifyAuditChain(path)).toMatchObject({ ok: false, brokenAt: { line: 4 } });
  });
  it("detects a deleted line", () => { const l = rd(); l.splice(2, 1); wr(l); expect(verifyAuditChain(path)).toMatchObject({ ok: false, brokenAt: { line: 3 } }); });
  it("detects reordered lines", () => { const l = rd(); [l[1], l[2]] = [l[2]!, l[1]!]; wr(l); expect(verifyAuditChain(path)).toMatchObject({ ok: false, brokenAt: { line: 2 } }); });
  it("detects a truncated middle (several lines removed)", () => { const l = rd(); l.splice(1, 3); wr(l); expect(verifyAuditChain(path)).toMatchObject({ ok: false, brokenAt: { line: 2 } }); });
  it("detects an inserted forged line", () => { const l = rd(); l.splice(3, 0, l[0]!); wr(l); expect(verifyAuditChain(path).ok).toBe(false); });
  it("detects garbage and blank lines", () => {
    const l = rd(); l.splice(2, 0, "not json"); wr(l); expect(verifyAuditChain(path)).toMatchObject({ ok: false, brokenAt: { line: 3 } });
    wr(rd().filter((x) => x !== "not json")); expect(verifyAuditChain(path).ok).toBe(true);
    writeFileSync(path, rd().join("\n\n") + "\n"); expect(verifyAuditChain(path).ok).toBe(false);
  });
  it("detects an unchained record appended after the chain started", () => {
    writeFileSync(path, readFileSync(path, "utf8") + JSON.stringify({ ts: 1, event: "execute" }) + "\n");
    expect(verifyAuditChain(path)).toMatchObject({ ok: false, brokenAt: { line: 7 } });
  });
  // Honest limits, pinned so the docs cannot drift from behaviour:
  it("does NOT detect truncation of the tail (needs an external anchor)", () => { wr(rd().slice(0, 4)); expect(verifyAuditChain(path).ok).toBe(true); });
  it("does NOT detect a full rewrite by someone who can write the file (plain sha256 has no secret)", () => {
    let prev = GENESIS; const out: string[] = [];
    for (const l of rd()) {
      const o = JSON.parse(l) as Record<string, unknown>; delete o.h; delete o.prev; o.outcome = "rewritten"; o.prev = prev;
      const body = JSON.stringify(o); const line = body.slice(0, -1) + `,"h":"${sha(body)}"}`; out.push(line); prev = sha(line);
    }
    wr(out); expect(verifyAuditChain(path).ok).toBe(true);
  });
});

describe("HMAC mode (AUDIT_HMAC_KEY)", () => {
  it("chains with HMAC-SHA256; verification needs the key", () => {
    fill(mk({ hmacKey: "k-secret" }), 3);
    const lines = rd();
    expect((JSON.parse(lines[1]!) as { prev: string }).prev).toBe(createHmac("sha256", "k-secret").update(lines[0]!).digest("hex"));
    expect(verifyAuditChain(path, { hmacKey: "k-secret" })).toMatchObject({ ok: true, mode: "hmac" });
    expect(verifyAuditChain(path).ok).toBe(false);
    expect(verifyAuditChain(path, { hmacKey: "wrong" }).ok).toBe(false);
  });
  it("a full rewrite with plain sha256 is caught when a key is configured", () => {
    fill(mk({ hmacKey: "k-secret" }), 3);
    let prev = GENESIS; const out: string[] = [];
    for (const l of rd()) { const o = JSON.parse(l) as Record<string, unknown>; delete o.h; o.prev = prev; const body = JSON.stringify(o); const line = body.slice(0, -1) + `,"h":"${sha(body)}"}`; out.push(line); prev = sha(line); }
    wr(out);
    expect(verifyAuditChain(path, { hmacKey: "k-secret" }).ok).toBe(false);
  });
});

describe("rotation", () => {
  const small = { maxBytes: 600, keep: 3 };
  it("rotates by size, carries the last hash into the new file, and verifies across files", () => {
    fill(mk(small), 12);
    expect(existsSync(`${path}.1`)).toBe(true);
    const lastOfRotated = rd(`${path}.1`).at(-1)!;
    expect((JSON.parse(rd()[0]!) as { prev: string }).prev).toBe(sha(lastOfRotated));
    expect(verifyAuditChain(path)).toMatchObject({ ok: true, records: expect.any(Number) });
    for (const f of [path, `${path}.1`]) expect(statSync(f).mode & 0o777).toBe(0o600);
  });
  it("keeps at most `keep` rotated files; the oldest retained file is reported as partial but ok", () => {
    fill(mk(small), 60);
    expect(existsSync(`${path}.3`)).toBe(true); expect(existsSync(`${path}.4`)).toBe(false);
    expect(verifyAuditChain(path)).toMatchObject({ ok: true, partial: true, files: 4 });
  });
  it("continues across rotation after a restart", () => {
    fill(mk(small), 7); fill(mk(small), 7);
    expect(verifyAuditChain(path).ok).toBe(true);
  });
  it("detects tampering inside a rotated file and names it", () => {
    fill(mk(small), 12);
    const l = rd(`${path}.1`); l[1] = l[1]!.replace('"sim"', '"hax"'); wr(l, `${path}.1`);
    const r = verifyAuditChain(path);
    expect(r.ok).toBe(false); expect(r.brokenAt?.file).toBe("audit.log.1"); expect(r.brokenAt?.line).toBe(2);
  });
  it("detects a deleted middle rotation file", () => {
    fill(mk({ maxBytes: 600, keep: 5 }), 30);
    rmSync(`${path}.2`);
    expect(verifyAuditChain(path).ok).toBe(false);
  });
  it("new file after rotation is 0600 even if umask would allow more", () => {
    fill(mk(small), 12); expect(statSync(path).mode & 0o777).toBe(0o600);
  });
});

describe("legacy (pre-chain) logs", () => {
  it("accepts an unchained prefix and chains onward from the hash of the last legacy line", () => {
    mkdirSync(join(dir, "data"), { recursive: true }); wr([JSON.stringify({ ts: 1, event: "propose" }), JSON.stringify({ ts: 2, event: "execute" })]);
    fill(mk(), 2);
    expect(verifyAuditChain(path)).toMatchObject({ ok: true, legacy: 2, records: 2 });
  });
});

describe("startup integrity check", () => {
  it("clean chain: no warning, no entry", () => {
    fill(mk(), 3); const warn = vi.fn();
    expect(mk({ warn }).checkIntegrity().ok).toBe(true);
    expect(warn).not.toHaveBeenCalled(); expect(rd()).toHaveLength(3);
  });
  it("broken chain: warns (does not throw) and records one audit.integrity entry, not one per restart", () => {
    fill(mk(), 4); const l = rd(); l.splice(1, 1); wr(l);
    const warn = vi.fn();
    const r = mk({ warn }).checkIntegrity();
    expect(r.ok).toBe(false); expect(warn).toHaveBeenCalledTimes(1);
    const last = JSON.parse(rd().at(-1)!) as { event: string; outcome: string; actor: string };
    expect(last).toMatchObject({ event: "audit.integrity", actor: "system" }); expect(last.outcome).toMatch(/^broken:audit\.log:2:/);
    const n = rd().length;
    mk({ warn }).checkIntegrity();
    expect(rd()).toHaveLength(n); expect(warn).toHaveBeenCalledTimes(2);
  });
});

describe("bridge audit-verify CLI", () => {
  const run = (...args: string[]) => spawnSync("node_modules/.bin/tsx", ["src/cli.ts", "audit-verify", ...args], { cwd: join(__dirname, ".."), encoding: "utf8", env: { ...process.env, AUDIT_HMAC_KEY: "" } });
  it("exits 0 on a clean log and 1 on a broken one, printing where", () => {
    fill(mk(), 4);
    const ok = run(path); expect(ok.status).toBe(0); expect(ok.stdout).toMatch(/OK/);
    const l = rd(); l[1] = l[1]!.replace("sim", "zzz"); wr(l);
    const bad = run(path); expect(bad.status).toBe(1); expect(bad.stdout).toMatch(/BROKEN.*audit\.log.*line 2/s);
  }, 30_000);
});
