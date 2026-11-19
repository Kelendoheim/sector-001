import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { Adapter, CommandResult, CommandSpec } from "@sector-001/core";
import { AuditLog } from "../src/commands/audit.js";
import { CommandService } from "../src/commands/service.js";
import { ProposalStore } from "../src/commands/proposals.js";
import type { CommandsConfig } from "../src/config.js";

class Fake implements Adapter {
  calls: unknown[] = []; hang?: Promise<void>;
  readonly id = "fake"; readonly kind = "fake";
  commands: Record<string, CommandSpec> = { dim: { name: "dim", description: "Set level", paramsSchema: z.object({ level: z.number().int().min(0).max(10) }).strict(), physical: true, risk: "medium" } };
  async execute(_n: string, params: unknown): Promise<CommandResult> { this.calls.push(params); await this.hang; return { ok: true, message: "done" }; }
}
let dir: string; let now: number; let file: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "prop-")); file = join(dir, "data", "proposals.json"); now = 1_000_000; });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const policy: CommandsConfig = { enabled: true, allow: ["dim"], rateLimit: { perMinute: 10 }, autoConfirm: false };
/** Simulates a process: fresh service, audit and store over the same files. */
function boot(ad = new Fake()) {
  const audit = new AuditLog(join(dir, "data", "audit.log"), { now: () => now });
  const store = new ProposalStore(file);
  const svc = new CommandService({ mode: "live", adapters: [ad], policy: { fake: policy }, audit, now: () => now, store });
  return { svc, ad, audit };
}
const auditLines = () => readFileSync(join(dir, "data", "audit.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
const propose = (svc: CommandService, level = 5) => svc.propose({ adapter: "fake", command: "dim", params: { level }, actor: "a" });

describe("durable proposals", () => {
  it("a pending proposal survives a restart and can be confirmed once, with the original frozen params", async () => {
    const a = boot(); const p = await propose(a.svc, 7); if (!p.ok) throw new Error();
    const b = boot(); // restart
    now += 10_000;
    const c = await b.svc.confirm(p.value.id, { actor: "a", paramsHash: p.value.paramsHash });
    expect(c).toMatchObject({ ok: true, value: { status: "executed" } });
    expect(b.ad.calls).toEqual([{ level: 7 }]); expect(a.ad.calls).toEqual([]);
  });
  it("persists id, adapter, command, params, paramsHash, expiresAt, status in a 0600 file", async () => {
    const { svc } = boot(); const p = await propose(svc); if (!p.ok) throw new Error();
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const j = JSON.parse(readFileSync(file, "utf8")) as { proposals: Array<Record<string, unknown>> };
    expect(j.proposals[0]).toMatchObject({ id: p.value.id, adapter: "fake", command: "dim", params: { level: 5 }, paramsHash: p.value.paramsHash, expiresAt: now + 60_000, status: "pending" });
  });
  it("proposals that expired while the daemon was down are marked expired and audited once at startup", async () => {
    const a = boot(); const p = await propose(a.svc); if (!p.ok) throw new Error();
    now += 120_000;
    const b = boot();
    expect(await b.svc.confirm(p.value.id, { actor: "a" })).toMatchObject({ ok: false, status: 410, error: "expired" });
    expect(b.ad.calls).toEqual([]);
    const exp = auditLines().filter((l) => l.event === "expire" && l.id === p.value.id);
    expect(exp).toHaveLength(1);
    boot(); boot();
    expect(auditLines().filter((l) => l.event === "expire" && l.id === p.value.id)).toHaveLength(1);
  });
  it("never re-executes an executed proposal after restart; confirm replays the stored result", async () => {
    const a = boot(); const p = await propose(a.svc); if (!p.ok) throw new Error();
    await a.svc.confirm(p.value.id, { actor: "a" });
    const b = boot();
    const r = await b.svc.confirm(p.value.id, { actor: "a" });
    expect(r).toMatchObject({ ok: true, value: { status: "executed", replayed: true, result: { ok: true } } });
    expect(b.ad.calls).toEqual([]); expect(a.ad.calls).toHaveLength(1);
  });
  it("crash mid-execution: status is written BEFORE execute, so restart marks it failed (interrupted) and does not re-run", async () => {
    const ad = new Fake(); ad.hang = new Promise(() => {}); // never resolves: simulates the process dying mid-call
    const a = boot(ad); const p = await propose(a.svc); if (!p.ok) throw new Error();
    void a.svc.confirm(p.value.id, { actor: "a" });
    await new Promise((r) => setTimeout(r, 20));
    expect(ad.calls).toHaveLength(1);
    expect((JSON.parse(readFileSync(file, "utf8")) as { proposals: Array<{ status: string }> }).proposals[0]!.status).toBe("executing");
    const b = boot();
    const r = await b.svc.confirm(p.value.id, { actor: "a" });
    expect(r).toMatchObject({ ok: true, value: { status: "failed", replayed: true, result: { ok: false } } });
    expect(b.ad.calls).toEqual([]);
    expect(auditLines().some((l) => l.event === "execute" && l.id === p.value.id && l.outcome === "interrupted")).toBe(true);
  });
  it("rejected proposals stay rejected after restart", async () => {
    const a = boot(); const p = await propose(a.svc); if (!p.ok) throw new Error();
    await a.svc.reject(p.value.id, { actor: "a" });
    const b = boot();
    expect(await b.svc.confirm(p.value.id, { actor: "a" })).toMatchObject({ ok: false, status: 409, error: "not_pending" });
    expect(b.ad.calls).toEqual([]);
  });
  it("a file edited on disk (params changed, hash not) is refused at restore and audited", async () => {
    const a = boot(); const p = await propose(a.svc, 3); if (!p.ok) throw new Error();
    const j = JSON.parse(readFileSync(file, "utf8")); j.proposals[0].params.level = 10; writeFileSync(file, JSON.stringify(j));
    const b = boot();
    expect(await b.svc.confirm(p.value.id, { actor: "a" })).toMatchObject({ ok: false });
    expect(b.ad.calls).toEqual([]);
    expect(auditLines().some((l) => l.event === "proposal.restore" && String(l.outcome).startsWith("rejected:hash_mismatch"))).toBe(true);
  });
  it("params that no longer satisfy the schema are refused at restore", async () => {
    const a = boot(); const p = await propose(a.svc, 3); if (!p.ok) throw new Error();
    const j = JSON.parse(readFileSync(file, "utf8")); j.proposals[0].params = { level: 99 }; j.proposals[0].paramsHash = "x"; writeFileSync(file, JSON.stringify(j));
    const b = boot();
    expect(await b.svc.confirm(p.value.id, { actor: "a" })).toMatchObject({ ok: false });
    expect(b.ad.calls).toEqual([]);
  });
  it("a corrupt store file is quarantined, startup continues, and it is audited", async () => {
    const a = boot(); await propose(a.svc);
    writeFileSync(file, "{not json");
    const b = boot();
    expect(await propose(b.svc)).toMatchObject({ ok: true });
    expect(readdirSync(join(dir, "data")).some((f) => f.startsWith("proposals.json.corrupt"))).toBe(true);
    expect(auditLines().some((l) => l.event === "proposal.restore" && String(l.outcome).startsWith("corrupt"))).toBe(true);
  });
  it("finished proposals are pruned from the file after the retention window", async () => {
    const a = boot(); const p = await propose(a.svc); if (!p.ok) throw new Error();
    await a.svc.confirm(p.value.id, { actor: "a" });
    now += 60_000 + 700_000; a.svc.sweep();
    expect((JSON.parse(readFileSync(file, "utf8")) as { proposals: unknown[] }).proposals).toHaveLength(0);
  });
  it("without a store the service behaves as before (in memory)", async () => {
    const audit = new AuditLog(join(dir, "data", "a.log"), { now: () => now });
    const svc = new CommandService({ mode: "live", adapters: [new Fake()], policy: { fake: policy }, audit, now: () => now });
    expect(await propose(svc)).toMatchObject({ ok: true }); expect(existsSync(file)).toBe(false);
  });
  it("refuses to execute if the 'executing' marker cannot be persisted (write-ahead failed)", async () => {
    const a = boot(); const p = await propose(a.svc); if (!p.ok) throw new Error();
    (a.svc as unknown as { o: { store: ProposalStore } }).o.store.save = () => { throw new Error("disk full"); };
    const r = await a.svc.confirm(p.value.id, { actor: "a" });
    expect(r).toMatchObject({ ok: false, status: 503 });
    expect(a.ad.calls).toEqual([]);
  });
});
