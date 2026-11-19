import type { Adapter, CommandResult, CommandSpec, Reading } from "@sector-001/core";

export interface GuardOptions { timeoutMs?: number; failThreshold?: number; baseCooldownMs?: number; maxCooldownMs?: number; now?: () => number }

/**
 * Wraps an adapter so a slow or failing integration can never stall or crash the daemon.
 * Always returns readings, including `adapter.up`. Error text is never emitted (it can echo URLs or tokens).
 */
export class GuardedAdapter implements Adapter {
  readonly id: string; readonly kind: string;
  private fails = 0; private openUntil = 0; private cooldown: number;
  private readonly o: Required<GuardOptions>;
  constructor(private readonly inner: Adapter, o: GuardOptions = {}) {
    this.id = inner.id; this.kind = inner.kind;
    this.o = { timeoutMs: 8000, failThreshold: 3, baseCooldownMs: 15_000, maxCooldownMs: 300_000, now: Date.now, ...o };
    this.cooldown = this.o.baseCooldownMs;
    if (inner.subscribe) this.subscribe = (emit) => this.guardedSubscribe(inner, emit);
  }
  /** Present only when the inner adapter can push. Polling stays the periodic resync. */
  subscribe?: (emit: (r: Reading) => void) => () => void;
  private guardedSubscribe(inner: Adapter, emit: (r: Reading) => void): () => void {
    const up = (v: boolean): Reading => ({ source: this.id, metric: "adapter.up", value: v, at: this.o.now() });
    const safe = (r: Reading) => { try { emit(r); } catch { /* a bad sink must not break the stream */ } };
    let announced = false;
    try {
      const off = inner.subscribe!((r) => {
        if (!announced) { announced = true; safe(up(true)); }
        safe(r);
      });
      return () => { try { off(); } catch { /* ignore */ } };
    } catch {
      safe(up(false)); // never include error text
      return () => {};
    }
  }
  async poll(): Promise<Reading[]> {
    const now = this.o.now();
    const up = (v: boolean): Reading => ({ source: this.id, metric: "adapter.up", value: v, at: now });
    if (now < this.openUntil) return [up(false)];
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error("timeout")), this.o.timeoutMs); });
      const rs = await Promise.race([this.inner.poll?.() ?? Promise.resolve([]), timeout]).finally(() => clearTimeout(timer));
      this.fails = 0; this.cooldown = this.o.baseCooldownMs; this.openUntil = 0;
      return [...rs, up(true)];
    } catch {
      this.fails++;
      if (this.fails >= this.o.failThreshold) {
        this.openUntil = now + this.cooldown;
        this.cooldown = Math.min(this.cooldown * 2, this.o.maxCooldownMs);
      }
      return [up(false)];
    }
  }
  /** Commands pass straight through: the breaker guards polling, and the command service has its own timeout. */
  get commands(): Readonly<Record<string, CommandSpec>> | undefined { return this.inner.commands; }
  execute(name: string, params: unknown): Promise<CommandResult> {
    return this.inner.execute ? this.inner.execute(name, params) : Promise.resolve({ ok: false, message: "adapter has no commands" });
  }
  close() { return this.inner.close?.(); }
}
