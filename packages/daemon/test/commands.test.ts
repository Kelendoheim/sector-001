import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { Adapter, CommandResult, CommandSpec, ServerMessage } from "@sector-001/core";
import { AuditLog } from "../src/commands/audit.js";
import { CommandService } from "../src/commands/service.js";
import type { CommandsConfig } from "../src/config.js";

const SECRET = "tok_SUPERSECRET_1234567890";

class Fake implements Adapter {
  calls: Array<[string, unknown]> = [];
  failNext = false;
  commands: Record<string, CommandSpec> = {
    ping: { name: "ping", description: "Ping it", paramsSchema: z.object({}).strict(), physical: false, risk: "low" },
    dim: { name: "dim", description: "Set level", paramsSchema: z.object({ level: z.number().int().min(0).max(10), password: z.string().optional() }).strict(), physical: true, risk: "medium" },
    water: { name: "water", description: "Start zone", paramsSchema: z.object({ zone: z.number().int() }).strict(), physical: true, risk: "high", irrigation: true },
  };
  constructor(readonly id = "fake", readonly kind = "fake") {}
  async execute(name: string, params: unknown): Promise<CommandResult> {
    this.calls.push([name, params]);
    if (this.failNext) { this.failNext = false; throw new Error(`boom with ${SECRET}`); }
    return { ok: true, message: "done" };
  }
}

let dir: string; let now: number; let audit: AuditLog; let events: ServerMessage[];
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "audit-")); now = 1_000_000; events = []; audit = new AuditLog(join(dir, "data", "audit.log"), { now: () => now, secrets: [SECRET] }); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function make(policy: Partial<CommandsConfig> | undefined, opts: { mode?: "demo" | "live"; adapter?: Fake } = {}) {
  const ad = opts.adapter ?? new Fake();
  const full = policy ? { enabled: false, allow: [], rateLimit: { perMinute: 10 }, autoConfirm: false, ...policy } : undefined;
  const svc = new CommandService({ mode: opts.mode ?? "live", adapters: [ad], policy: full ? { [ad.id]: full as CommandsConfig } : {}, audit, now: () => now, publish: (m) => events.push(m) });
  return { svc, ad };
}
const on = { enabled: true, allow: ["ping", "dim", "water"] };
const lines = () => readFileSync(audit.path, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);

describe("CommandService propose", () => {
  it("returns id, summary, expiresAt (60s) and requiresConfirm", async () => {
    const { svc } = make(on);
    const r = await svc.propose({ adapter: "fake", command: "dim", params: { level: 5 }, actor: "abc" });
    expect(r.ok).toBe(true); if (!r.ok) return;
    expect(r.value.id).toMatch(/^[0-9a-f-]{16,}$/);
    expect(r.value.expiresAt).toBe(now + 60_000);
    expect(r.value.requiresConfirm).toBe(true);
    expect(r.value.summary).toContain("fake.dim");
  });
  it("rejects when the adapter has no commands policy, is disabled, or the command is not allow-listed", async () => {
    expect(await make(undefined).svc.propose({ adapter: "fake", command: "ping", params: {}, actor: "a" })).toMatchObject({ ok: false, status: 403, error: "commands_disabled" });
    expect(await make({ enabled: false, allow: ["ping"] }).svc.propose({ adapter: "fake", command: "ping", params: {}, actor: "a" })).toMatchObject({ ok: false, status: 403, error: "commands_disabled" });
    expect(await make({ enabled: true, allow: ["ping"] }).svc.propose({ adapter: "fake", command: "dim", params: { level: 1 }, actor: "a" })).toMatchObject({ ok: false, status: 403, error: "not_allowed" });
  });
  it("404s unknown adapters and commands, 400s invalid params", async () => {
    const { svc } = make(on);
    expect(await svc.propose({ adapter: "nope", command: "ping", params: {}, actor: "a" })).toMatchObject({ ok: false, status: 404 });
    expect(await svc.propose({ adapter: "fake", command: "nope", params: {}, actor: "a" })).toMatchObject({ ok: false, status: 404 });
    expect(await svc.propose({ adapter: "fake", command: "dim", params: { level: 99 }, actor: "a" })).toMatchObject({ ok: false, status: 400, error: "invalid_params" });
    expect(await svc.propose({ adapter: "fake", command: "dim", params: { level: 1, extra: 1 }, actor: "a" })).toMatchObject({ ok: false, status: 400 });
  });
  it("rate limits per adapter per minute, and recovers after the window", async () => {
    const { svc } = make({ ...on, rateLimit: { perMinute: 2 } });
    const p = () => svc.propose({ adapter: "fake", command: "ping", params: {}, actor: "a" });
    expect((await p()).ok).toBe(true); expect((await p()).ok).toBe(true);
    expect(await p()).toMatchObject({ ok: false, status: 429, error: "rate_limited" });
    now += 60_001;
    expect((await p()).ok).toBe(true);
  });
  it("in demo mode only sim adapters can run commands", async () => {
    const { svc } = make(on, { mode: "demo" });
    expect(await svc.propose({ adapter: "fake", command: "ping", params: {}, actor: "a" })).toMatchObject({ ok: false, status: 403, error: "demo_sim_only" });
    const sim = new Fake("sim", "sim");
    const { svc: s2 } = make(on, { mode: "demo", adapter: sim });
    expect((await s2.propose({ adapter: "sim", command: "ping", params: {}, actor: "a" })).ok).toBe(true);
  });
  it("autoConfirm runs only non-physical low-risk commands; physical always needs a confirm", async () => {
    const { svc, ad } = make({ ...on, autoConfirm: true });
    const a = await svc.propose({ adapter: "fake", command: "ping", params: {}, actor: "a" });
    expect(a).toMatchObject({ ok: true, value: { requiresConfirm: false, status: "executed" } });
    expect(ad.calls).toHaveLength(1);
    const b = await svc.propose({ adapter: "fake", command: "dim", params: { level: 1 }, actor: "a" });
    expect(b).toMatchObject({ ok: true, value: { requiresConfirm: true, status: "pending" } });
    expect(ad.calls).toHaveLength(1);
  });
  it("default (autoConfirm false) requires confirm even for low-risk ping", async () => {
    const { svc } = make(on);
    expect(await svc.propose({ adapter: "fake", command: "ping", params: {}, actor: "a" })).toMatchObject({ ok: true, value: { requiresConfirm: true } });
  });
});

describe("CommandService confirm", () => {
  it("executes exactly once; a second confirm returns the stored result without re-running", async () => {
    const { svc, ad } = make(on);
    const p = await svc.propose({ adapter: "fake", command: "dim", params: { level: 3 }, actor: "a" }); if (!p.ok) throw new Error();
    const [c1, c2] = await Promise.all([svc.confirm(p.value.id, { actor: "a" }), svc.confirm(p.value.id, { actor: "a" })]);
    expect(c1).toMatchObject({ ok: true, value: { status: "executed", result: { ok: true } } });
    expect(c2).toMatchObject({ ok: true, value: { status: "executed" } });
    const c3 = await svc.confirm(p.value.id, { actor: "a" });
    expect(c3).toMatchObject({ ok: true, value: { replayed: true } });
    expect(ad.calls).toEqual([["dim", { level: 3 }]]);
  });
  it("expires after 60s: 410, never executes, audited once", async () => {
    const { svc, ad } = make(on);
    const p = await svc.propose({ adapter: "fake", command: "dim", params: { level: 3 }, actor: "a" }); if (!p.ok) throw new Error();
    now += 60_001;
    expect(await svc.confirm(p.value.id, { actor: "a" })).toMatchObject({ ok: false, status: 410, error: "expired" });
    expect(await svc.confirm(p.value.id, { actor: "a" })).toMatchObject({ ok: false, status: 410 });
    expect(ad.calls).toHaveLength(0);
    expect(lines().filter((l) => l.event === "expire")).toHaveLength(1);
  });
  it("sweep() audits expiry without a confirm attempt", async () => {
    const { svc } = make(on);
    await svc.propose({ adapter: "fake", command: "dim", params: { level: 3 }, actor: "a" });
    now += 61_000; svc.sweep(); svc.sweep();
    expect(lines().filter((l) => l.event === "expire")).toHaveLength(1);
    expect(events.some((e) => e.type === "command" && e.event === "expired")).toBe(true);
  });
  it("params are immutable after propose: caller mutation, params in confirm body, or a wrong hash are all refused/ignored", async () => {
    const { svc, ad } = make(on);
    const params = { level: 2 };
    const p = await svc.propose({ adapter: "fake", command: "dim", params, actor: "a" }); if (!p.ok) throw new Error();
    params.level = 10; // caller tampers with its own object
    expect(await svc.confirm(p.value.id, { actor: "a", params: { level: 10 } })).toMatchObject({ ok: false, status: 400, error: "params_immutable" });
    expect(await svc.confirm(p.value.id, { actor: "a", paramsHash: "deadbeef" })).toMatchObject({ ok: false, status: 409, error: "params_mismatch" });
    expect(ad.calls).toHaveLength(0);
    expect((await svc.confirm(p.value.id, { actor: "a", paramsHash: p.value.paramsHash })).ok).toBe(true);
    expect(ad.calls).toEqual([["dim", { level: 2 }]]);
  });
  it("unknown id 404; rejected proposal cannot be confirmed", async () => {
    const { svc, ad } = make(on);
    expect(await svc.confirm("nope", { actor: "a" })).toMatchObject({ ok: false, status: 404 });
    const p = await svc.propose({ adapter: "fake", command: "dim", params: { level: 3 }, actor: "a" }); if (!p.ok) throw new Error();
    expect((await svc.reject(p.value.id, { actor: "a" })).ok).toBe(true);
    expect(await svc.confirm(p.value.id, { actor: "a" })).toMatchObject({ ok: false, status: 409, error: "not_pending" });
    expect(ad.calls).toHaveLength(0);
  });
  it("re-checks policy at confirm time (disabled after propose)", async () => {
    const policy: CommandsConfig = { enabled: true, allow: ["dim"], rateLimit: { perMinute: 10 }, autoConfirm: false };
    const ad = new Fake();
    const svc = new CommandService({ mode: "live", adapters: [ad], policy: { fake: policy }, audit, now: () => now });
    const p = await svc.propose({ adapter: "fake", command: "dim", params: { level: 3 }, actor: "a" }); if (!p.ok) throw new Error();
    policy.enabled = false;
    expect(await svc.confirm(p.value.id, { actor: "a" })).toMatchObject({ ok: false, status: 403 });
    expect(ad.calls).toHaveLength(0);
  });
  it("adapter failure is reported as failed without leaking the error text", async () => {
    const { svc, ad } = make(on); ad.failNext = true;
    const p = await svc.propose({ adapter: "fake", command: "dim", params: { level: 3 }, actor: "a" }); if (!p.ok) throw new Error();
    const c = await svc.confirm(p.value.id, { actor: "a" });
    expect(c).toMatchObject({ ok: true, value: { status: "failed", result: { ok: false } } });
    expect(JSON.stringify(c)).not.toContain(SECRET);
    expect(readFileSync(audit.path, "utf8")).not.toContain(SECRET);
  });
  it("broadcasts proposed/executed without params", async () => {
    const { svc } = make(on);
    const p = await svc.propose({ adapter: "fake", command: "dim", params: { level: 3, password: "hunter2" }, actor: "a" }); if (!p.ok) throw new Error();
    await svc.confirm(p.value.id, { actor: "a" });
    const cmd = events.filter((e) => e.type === "command");
    expect(cmd.map((e) => e.type === "command" && e.event)).toEqual(["proposed", "executed"]);
    expect(JSON.stringify(events)).not.toContain("hunter2");
    expect(JSON.stringify(events)).not.toContain('"params"');
  });
});

describe("audit log", () => {
  it("is JSONL, mode 0600, one line per propose/confirm/execute/reject/expire with sanitized params and no secrets", async () => {
    const { svc } = make(on);
    const p = await svc.propose({ adapter: "fake", command: "dim", params: { level: 3, password: "hunter2" }, actor: "ab12cd34" }); if (!p.ok) throw new Error();
    await svc.confirm(p.value.id, { actor: "ab12cd34" });
    const q = await svc.propose({ adapter: "fake", command: "dim", params: { level: 4 }, actor: "ab12cd34" }); if (!q.ok) throw new Error();
    await svc.reject(q.value.id, { actor: "ab12cd34" });
    await svc.propose({ adapter: "fake", command: "dim", params: { level: 5, password: SECRET }, actor: "ab12cd34" });
    now += 61_000; svc.sweep();
    expect(statSync(audit.path).mode & 0o777).toBe(0o600);
    const l = lines();
    expect(l.map((x) => x.event)).toEqual(["propose", "confirm", "execute", "propose", "reject", "propose", "expire"]);
    for (const e of l) { expect(e).toMatchObject({ adapter: "fake", command: "dim", actor: "ab12cd34" }); expect(typeof e.ts).toBe("number"); expect(e.outcome).toBeTruthy(); }
    expect((l[0]!.params as Record<string, unknown>)).toEqual({ level: 3, password: "[redacted]" });
    const raw = readFileSync(audit.path, "utf8");
    expect(raw).not.toContain("hunter2"); expect(raw).not.toContain(SECRET);
  });
  it("records denials (disabled, rate limit) too", async () => {
    const { svc } = make({ enabled: false, allow: [] });
    await svc.propose({ adapter: "fake", command: "ping", params: {}, actor: "a" });
    expect(lines()[0]).toMatchObject({ event: "propose", outcome: "denied:commands_disabled" });
  });
  it("tail() is bounded and newest first; scrubs secrets and token-like keys; never grows other than by append", () => {
    for (let i = 0; i < 30; i++) audit.append({ event: "propose", adapter: "x", command: "c", outcome: "ok", actor: "a", params: { i, apiKey: "k", note: `has ${SECRET} inside`, nested: { token: "t" } } });
    const t = audit.tail(5);
    expect(t).toHaveLength(5);
    expect((t[0]!.params as { i: number }).i).toBe(29);
    expect(audit.tail(10_000).length).toBe(30);
    expect(audit.tail(0).length).toBe(1);
    const raw = readFileSync(audit.path, "utf8");
    expect(raw).not.toContain(SECRET); expect(raw).not.toMatch(/"apiKey":"k"/); expect(raw).not.toMatch(/"token":"t"/);
    expect(raw.trim().split("\n")).toHaveLength(30);
  });
  it("tail() on a missing file is empty", () => { expect(new AuditLog(join(dir, "none.log")).tail(5)).toEqual([]); });
});
