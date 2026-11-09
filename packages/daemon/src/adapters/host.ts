import { readFile, statfs } from "node:fs/promises";
import type { Adapter, Reading } from "@sector-001/core";

export function parseCpu(stat: string): { busy: number; total: number } {
  const line = stat.split("\n").find((l) => l.startsWith("cpu "));
  if (!line) throw new Error("/proc/stat has no aggregate cpu line");
  const n = line.trim().split(/\s+/).slice(1).map(Number);
  if (n.length < 7 || n.some((x) => !Number.isFinite(x))) throw new Error("/proc/stat cpu line is malformed");
  const [user = 0, nice = 0, system = 0, idle = 0, iowait = 0, irq = 0, softirq = 0, steal = 0] = n;
  const idleAll = idle + iowait;
  const total = user + nice + system + idleAll + irq + softirq + steal;
  return { busy: total - idleAll, total };
}

export function parseMem(meminfo: string): number {
  const get = (k: string) => Number(new RegExp(`^${k}:\\s+(\\d+)`, "m").exec(meminfo)?.[1]);
  const total = get("MemTotal"), avail = get("MemAvailable");
  if (!Number.isFinite(total) || !Number.isFinite(avail) || total <= 0) throw new Error("/proc/meminfo is missing MemTotal/MemAvailable");
  return round1(((total - avail) / total) * 100);
}
const round1 = (n: number) => Math.round(n * 10) / 10;

export interface HostOptions {
  id: string; name?: string; path?: string; now?: () => number;
  read?: (p: string) => Promise<string>;
  statfs?: (p: string) => Promise<{ blocks: number; bfree: number; bavail: number }>;
}

/** Linux host metrics from /proc and statfs. Metrics are prefixed with `name` (default "host"). */
export class HostAdapter implements Adapter {
  readonly kind = "host";
  readonly id: string;
  private readonly p: string;
  private readonly now: () => number;
  private readonly read: (p: string) => Promise<string>;
  private readonly fs: NonNullable<HostOptions["statfs"]>;
  private readonly path: string;
  private prev: { busy: number; total: number } | null = null;
  constructor(o: HostOptions) {
    this.id = o.id; this.p = o.name ?? "host"; this.path = o.path ?? "/";
    this.now = o.now ?? Date.now;
    this.read = o.read ?? ((x) => readFile(x, "utf8"));
    this.fs = o.statfs ?? ((x) => statfs(x));
  }
  async poll(): Promise<Reading[]> {
    const at = this.now(); const out: Reading[] = [];
    const push = (metric: string, value: number, unit?: string) =>
      out.push({ source: this.id, metric: `${this.p}.${metric}`, value, ...(unit ? { unit } : {}), at });
    const cpu = parseCpu(await this.read("/proc/stat"));
    if (this.prev && cpu.total > this.prev.total) push("cpu.used_pct", round1(((cpu.busy - this.prev.busy) / (cpu.total - this.prev.total)) * 100), "%");
    this.prev = cpu;
    push("memory.used_pct", parseMem(await this.read("/proc/meminfo")), "%");
    const d = await this.fs(this.path);
    const used = d.blocks - d.bfree, denom = used + d.bavail;
    if (denom > 0) push("disk.used_pct", round1((used / denom) * 100), "%");
    const load = Number((await this.read("/proc/loadavg")).split(/\s+/)[0]);
    if (Number.isFinite(load)) push("load.1m", load);
    return out;
  }
}
