import { z } from "zod";
import type { Adapter, CommandResult, CommandSpec, Reading } from "@sector-001/core";

/** Small deterministic PRNG so demo runs and tests are reproducible. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface SimOptions { id?: string; seed?: number; now?: () => number; nodes?: number }

/** Simulated fleet so the dashboard runs with no hardware. Node 2 periodically leaks memory. */
export class SimAdapter implements Adapter {
  readonly kind = "sim";
  readonly id: string;
  private readonly rnd: () => number;
  private readonly now: () => number;
  private readonly nodes: number;
  private tick = 0;
  private readonly load = new Map<number, number>();
  /** Harmless demo commands so the propose/confirm/audit flow can be exercised with no hardware. */
  readonly commands: Record<string, CommandSpec> = {
    ping: { name: "ping", description: "Ping the simulator", paramsSchema: z.object({}).strict(), physical: false, risk: "low" },
    "set-load": { name: "set-load", description: "Pin a simulated node's CPU", paramsSchema: z.object({ node: z.number().int().min(1).max(8), pct: z.number().min(0).max(100) }).strict(), physical: true, risk: "medium" },
  };
  async execute(name: string, params: unknown): Promise<CommandResult> {
    if (name === "ping") return { ok: true, message: "pong" };
    if (name === "set-load") {
      const p = this.commands["set-load"]!.paramsSchema.safeParse(params);
      if (!p.success) return { ok: false, message: "invalid params" };
      const { node, pct } = p.data as { node: number; pct: number };
      this.load.set(node, pct);
      return { ok: true, message: `node${node} load set to ${pct}%` };
    }
    return { ok: false, message: "unknown command" };
  }
  constructor(o: SimOptions = {}) {
    this.id = o.id ?? "sim";
    this.rnd = mulberry32(o.seed ?? 1);
    this.now = o.now ?? Date.now;
    this.nodes = o.nodes ?? 3;
  }
  async poll(): Promise<Reading[]> {
    const at = this.now();
    const t = this.tick++;
    const out: Reading[] = [];
    const push = (metric: string, value: number | string | boolean, unit?: string, tags?: Record<string, string>) =>
      out.push({ source: this.id, metric, value, ...(unit ? { unit } : {}), at, ...(tags ? { tags } : {}) });
    for (let n = 1; n <= this.nodes; n++) {
      const leak = n === 2 ? Math.min(40, (t % 60) * 0.9) : 0; // node 2 climbs, then resets
      const cpu = round(15 + this.rnd() * 25 + (n === 3 ? 20 : 0));
      push(`node${n}.cpu.used_pct`, this.load.get(n) ?? cpu, "%");
      push(`node${n}.memory.used_pct`, round(Math.min(99, 45 + this.rnd() * 8 + leak)), "%");
      push(`node${n}.disk.used_pct`, round(52 + n * 6 + this.rnd()), "%");
      push(`node${n}.container.state`, this.rnd() > 0.995 ? "down" : "up");
    }
    push("dns.queries_blocked_pct", round(18 + this.rnd() * 6), "%");
    push("net.wan.latency_ms", round(11 + this.rnd() * 9), "ms");
    return out;
  }
}
const round = (n: number) => Math.round(n * 10) / 10;
