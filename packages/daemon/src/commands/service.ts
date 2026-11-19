import { createHash, randomUUID } from "node:crypto";
import { descriptorFor, type ParamsDescriptor } from "@sector-001/core";
import type { Adapter, CommandResult, CommandSpec, ServerMessage } from "@sector-001/core";
import type { CommandsConfig } from "../config.js";
import type { AuditLog } from "./audit.js";
import type { ProposalStore, StoredProposal } from "./proposals.js";

export const PROPOSAL_TTL_MS = 60_000;
const RETAIN_MS = 600_000;
const MAX_PENDING = 100;
const EXEC_TIMEOUT_MS = 10_000;

export type Failure = { ok: false; status: number; error: string; message?: string };
export type Res<T> = { ok: true; value: T } | Failure;
const fail = (status: number, error: string, message?: string): Failure => ({ ok: false, status, error, ...(message ? { message } : {}) });

export type ProposalStatus = "pending" | "executing" | "executed" | "failed" | "rejected" | "expired";

interface Proposal {
  id: string; adapter: string; command: string; spec: CommandSpec;
  params: unknown; paramsHash: string; actor: string;
  createdAt: number; expiresAt: number; status: ProposalStatus; summary: string;
  result?: CommandResult; running?: Promise<CommandResult>;
}

export interface ProposeView { id: string; summary: string; expiresAt: number; requiresConfirm: boolean; paramsHash: string; status: ProposalStatus; result?: CommandResult }
export interface ConfirmView { id: string; status: ProposalStatus; result?: CommandResult; replayed?: boolean }

export interface ServiceOptions {
  mode: "demo" | "live";
  adapters: Adapter[];
  /** Per adapter id. Read live on every call, so a config change takes effect on the next request. */
  policy: Record<string, CommandsConfig>;
  audit: AuditLog;
  now?: () => number;
  publish?: (m: ServerMessage) => void;
  /** Durable proposal table. Without it proposals live in memory only (a restart drops them). */
  store?: ProposalStore;
}

const hashParams = (p: unknown) => createHash("sha256").update(JSON.stringify(p)).digest("hex");
function deepFreeze<T>(v: T): T { if (v && typeof v === "object") { Object.values(v as object).forEach(deepFreeze); Object.freeze(v); } return v; }

/**
 * Two-phase command execution: propose (validate + policy + rate limit) then confirm (execute once).
 * Proposed params are cloned, frozen and hashed; confirm cannot supply or change them.
 */
export class CommandService {
  private readonly proposals = new Map<string, Proposal>();
  private readonly hits = new Map<string, number[]>();
  private readonly now: () => number;
  constructor(private readonly o: ServiceOptions) { this.now = o.now ?? Date.now; this.restore(); }
  get auditLog(): AuditLog { return this.o.audit; }

  /** What the UI may list: declared commands of adapters whose commands are enabled. Never includes params values. */
  describe(): Array<{ adapter: string; command: string; description: string; physical: boolean; risk: string; allowed: boolean; params: ParamsDescriptor }> {
    const out = [];
    for (const a of this.o.adapters) {
      const pol = this.o.policy[a.id];
      if (!pol?.enabled) continue;
      for (const s of Object.values(a.commands ?? {})) out.push({ adapter: a.id, command: s.name, description: s.description, physical: s.physical, risk: s.risk, allowed: pol.allow.includes(s.name), params: descriptorFor(s) });
    }
    return out;
  }

  private toStored(p: Proposal): StoredProposal {
    return { id: p.id, adapter: p.adapter, command: p.command, params: p.params, paramsHash: p.paramsHash, actor: p.actor, createdAt: p.createdAt, expiresAt: p.expiresAt, status: p.status, summary: p.summary, ...(p.result ? { result: p.result } : {}) };
  }
  /** Throws if the store cannot be written. */
  private persistStrict(): void { this.o.store?.save([...this.proposals.values()].map((p) => this.toStored(p))); }
  /** For transitions where losing the write is safe (the on-disk state is then the more cautious earlier one). */
  private persist(): void { try { this.persistStrict(); } catch (e) { console.warn(`[commands] could not persist proposals: ${(e as Error).message}`); } }

  /**
   * Startup: reload the table. Pending proposals past their expiry become `expired` (audited once); a proposal that was
   * `executing` when the process died is marked `failed` (interrupted) and is NEVER re-run, because the adapter call may
   * or may not have happened. Anything that fails re-validation is refused and audited.
   */
  private restore(): void {
    const store = this.o.store; if (!store) return;
    const { proposals, corrupt } = store.load();
    if (corrupt) this.log("proposal.restore", { adapter: "-", command: "-", actor: "system" }, "corrupt:quarantined");
    const t = this.now();
    for (const s of proposals) {
      const refuse = (why: string) => this.log("proposal.restore", { adapter: s.adapter, command: s.command, id: s.id, actor: "system" }, `rejected:${why}`);
      const spec = this.o.adapters.find((a) => a.id === s.adapter)?.commands?.[s.command];
      const finished = s.status !== "pending" && s.status !== "executing";
      if (hashParams(s.params) !== s.paramsHash) { refuse("hash_mismatch"); continue; }
      if (!finished) {
        if (!spec) { refuse("unknown_command"); continue; }
        if (!spec.paramsSchema.safeParse(s.params ?? {}).success) { refuse("invalid_params"); continue; }
      }
      const p: Proposal = { ...s, spec: spec as CommandSpec, params: deepFreeze(structuredClone(s.params)), actor: String(s.actor ?? "system") };
      this.proposals.set(p.id, p);
      const ctx = { adapter: p.adapter, command: p.command, id: p.id, actor: p.actor };
      if (p.status === "executing") {
        p.status = "failed"; p.result = { ok: false, message: "interrupted by restart; not re-run" };
        this.log("execute", ctx, "interrupted");
      } else if (p.status === "pending" && t > p.expiresAt) {
        this.expire(p);
      }
    }
    this.persist();
  }

  private log(event: Parameters<AuditLog["append"]>[0]["event"], p: { adapter: string; command: string; id?: string; actor: string; params?: unknown }, outcome: string) {
    this.o.audit.append({ event, adapter: p.adapter, command: p.command, outcome, actor: p.actor, ...(p.id ? { id: p.id } : {}), ...(p.params !== undefined ? { params: p.params } : {}) });
  }
  private emit(event: "proposed" | "executed" | "rejected" | "expired", p: Proposal, ok?: boolean) {
    this.o.publish?.({ type: "command", event, id: p.id, adapter: p.adapter, command: p.command, summary: p.summary, ...(ok !== undefined ? { ok } : {}), at: this.now() });
  }

  /** Static gates shared by propose, confirm and automation. */
  private gate(adapterId: string, command: string): Res<{ adapter: Adapter; spec: CommandSpec; pol: CommandsConfig }> {
    const adapter = this.o.adapters.find((a) => a.id === adapterId);
    if (!adapter) return fail(404, "unknown_adapter");
    if (this.o.mode === "demo" && adapter.kind !== "sim") return fail(403, "demo_sim_only", "demo mode runs commands only against the sim adapter");
    const spec = adapter.commands?.[command];
    if (!spec || !adapter.execute) return fail(404, "unknown_command");
    const pol = this.o.policy[adapterId];
    if (!pol || !pol.enabled) return fail(403, "commands_disabled");
    if (!pol.allow.includes(command)) return fail(403, "not_allowed");
    return { ok: true, value: { adapter, spec, pol } };
  }

  async propose(i: { adapter: string; command: string; params: unknown; actor: string; automation?: { allowIrrigation: boolean } }): Promise<Res<ProposeView>> {
    const ctx = { adapter: i.adapter, command: i.command, actor: i.actor, params: i.params };
    const deny = (f: Failure) => { this.log("propose", ctx, `denied:${f.error}`); return f; };
    this.sweep();
    const g = this.gate(i.adapter, i.command);
    if (!g.ok) return deny(g);
    const { spec, pol } = g.value;
    if (i.automation && spec.irrigation && !i.automation.allowIrrigation) return deny(fail(403, "irrigation_not_allowed"));
    const parsed = spec.paramsSchema.safeParse(i.params ?? {});
    if (!parsed.success) return deny(fail(400, "invalid_params", parsed.error.issues.map((x) => `${x.path.join(".") || "params"}: ${x.message}`).slice(0, 5).join("; ")));
    if ([...this.proposals.values()].filter((p) => p.status === "pending").length >= MAX_PENDING) return deny(fail(429, "too_many_pending"));
    const t = this.now();
    const recent = (this.hits.get(i.adapter) ?? []).filter((x) => x > t - 60_000);
    if (recent.length >= pol.rateLimit.perMinute) { this.hits.set(i.adapter, recent); return deny(fail(429, "rate_limited")); }
    this.hits.set(i.adapter, [...recent, t]);

    const params = deepFreeze(structuredClone(parsed.data) as unknown);
    const safe = this.o.audit.sanitize(params);
    const p: Proposal = {
      id: randomUUID(), adapter: i.adapter, command: i.command, spec, params, paramsHash: hashParams(params), actor: i.actor,
      createdAt: t, expiresAt: t + PROPOSAL_TTL_MS, status: "pending",
      summary: `${i.adapter}.${i.command}: ${spec.description}${Object.keys(safe as object).length ? ` ${JSON.stringify(safe)}` : ""}${spec.physical ? " [physical]" : ""}`.slice(0, 400),
    };
    this.proposals.set(p.id, p);
    try { this.persistStrict(); } catch { this.proposals.delete(p.id); return deny(fail(503, "store_unavailable", "could not persist the proposal")); }
    this.log("propose", { ...ctx, id: p.id, params }, "ok");
    this.emit("proposed", p);
    const auto = !!i.automation || (pol.autoConfirm && !spec.physical && spec.risk === "low");
    if (auto) {
      const r = await this.run(p, i.actor, i.automation ? "automation" : "auto");
      if (!r) return deny(fail(503, "store_unavailable", "could not persist the proposal state"));
      return { ok: true, value: { ...this.view(p), requiresConfirm: false, result: r } };
    }
    return { ok: true, value: this.view(p) };
  }

  private view(p: Proposal): ProposeView {
    return { id: p.id, summary: p.summary, expiresAt: p.expiresAt, requiresConfirm: true, paramsHash: p.paramsHash, status: p.status, ...(p.result ? { result: p.result } : {}) };
  }

  async confirm(id: string, i: { actor: string; params?: unknown; paramsHash?: string }): Promise<Res<ConfirmView>> {
    const sid = String(id).slice(0, 64);
    const p = this.proposals.get(sid);
    const ctx = p ? { adapter: p.adapter, command: p.command, id: p.id, actor: i.actor } : { adapter: "-", command: "-", id: sid, actor: i.actor };
    const deny = (f: Failure) => { this.log("confirm", ctx, `denied:${f.error}`); return f; };
    if (i.params !== undefined) return deny(fail(400, "params_immutable", "params are fixed at propose time"));
    if (!p) return deny(fail(404, "unknown_proposal"));
    if (p.status === "executed" || p.status === "failed" || p.status === "executing") {
      const result = p.running ? await p.running : p.result;
      this.log("confirm", ctx, "replay");
      return { ok: true, value: { id: p.id, status: p.status === "executing" ? (result?.ok ? "executed" : "failed") : p.status, ...(result ? { result } : {}), replayed: true } };
    }
    if (p.status === "pending" && this.now() > p.expiresAt) { this.expire(p); return deny(fail(410, "expired")); }
    if (p.status === "expired") return deny(fail(410, "expired"));
    if (p.status !== "pending") return deny(fail(409, "not_pending"));
    if (i.paramsHash !== undefined && i.paramsHash !== p.paramsHash) return deny(fail(409, "params_mismatch"));
    const g = this.gate(p.adapter, p.command);
    if (!g.ok) return deny(g);
    const result = await this.run(p, i.actor, "ok");
    if (!result) return deny(fail(503, "store_unavailable", "could not persist the proposal state; nothing was executed"));
    return { ok: true, value: { id: p.id, status: p.status, result } };
  }

  async reject(id: string, i: { actor: string }): Promise<Res<ConfirmView>> {
    const sid = String(id).slice(0, 64);
    const p = this.proposals.get(sid);
    if (!p) { this.log("reject", { adapter: "-", command: "-", id: sid, actor: i.actor }, "denied:unknown_proposal"); return fail(404, "unknown_proposal"); }
    if (p.status !== "pending") { this.log("reject", { adapter: p.adapter, command: p.command, id: p.id, actor: i.actor }, `denied:${p.status}`); return fail(409, "not_pending"); }
    if (this.now() > p.expiresAt) { this.expire(p); return fail(410, "expired"); }
    p.status = "rejected"; this.persist();
    this.log("reject", { adapter: p.adapter, command: p.command, id: p.id, actor: i.actor }, "ok");
    this.emit("rejected", p);
    return { ok: true, value: { id: p.id, status: "rejected" } };
  }

  /** Single execution path. The status flips synchronously, so a second confirm can never start a second run. */
  private run(p: Proposal, actor: string, how: string): Promise<CommandResult> | undefined {
    p.status = "executing";
    // Write-ahead: the `executing` marker must be on disk BEFORE the adapter is called. If we die mid-call, restart sees it and never re-runs.
    try { this.persistStrict(); } catch { p.status = "pending"; return undefined; }
    const ctx = { adapter: p.adapter, command: p.command, id: p.id, actor };
    this.log("confirm", { ...ctx, params: p.params }, how);
    const adapter = this.o.adapters.find((a) => a.id === p.adapter)!;
    p.running = (async (): Promise<CommandResult> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error("timeout")), EXEC_TIMEOUT_MS); });
        const r = await Promise.race([adapter.execute!(p.command, p.params), timeout]);
        return { ok: r.ok === true, ...(r.message ? { message: this.o.audit.scrubString(r.message).slice(0, 200) } : {}) };
      } catch {
        return { ok: false, message: "command failed" }; // raw error text can echo URLs or tokens
      } finally { clearTimeout(timer); }
    })().then((r) => {
      p.result = r; p.status = r.ok ? "executed" : "failed"; p.running = undefined; this.persist();
      this.log("execute", ctx, r.ok ? "ok" : "failed");
      this.emit("executed", p, r.ok);
      return r;
    });
    return p.running;
  }

  private expire(p: Proposal) {
    if (p.status !== "pending") return;
    p.status = "expired"; this.persist();
    this.log("expire", { adapter: p.adapter, command: p.command, id: p.id, actor: p.actor }, "expired");
    this.emit("expired", p);
  }

  /** Expire stale pending proposals (audited once each) and drop old finished ones. Called on every propose and by a timer. */
  sweep(): void {
    const t = this.now(); let pruned = false;
    for (const p of this.proposals.values()) {
      if (p.status === "pending" && t > p.expiresAt) this.expire(p);
      if (p.status !== "pending" && p.status !== "executing" && t > p.expiresAt + RETAIN_MS) { this.proposals.delete(p.id); pruned = true; }
    }
    if (pruned) this.persist();
  }
}
