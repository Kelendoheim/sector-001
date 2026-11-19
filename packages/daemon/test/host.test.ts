import { describe, expect, it } from "vitest";
import { HostAdapter, parseCpu, parseMem, parseVmStat } from "../src/adapters/host.js";

const STAT1 = "cpu  1000 0 500 8000 100 0 50 0 0 0\ncpu0 1 2 3\n";
const STAT2 = "cpu  1300 0 700 8400 100 0 50 0 0 0\n";
const MEM = "MemTotal:        8000000 kB\nMemFree: 1000000 kB\nMemAvailable:    2000000 kB\n";

describe("parsers", () => {
  it("parseCpu returns busy and total jiffies (idle + iowait count as idle)", () => {
    expect(parseCpu(STAT1)).toEqual({ busy: 1550, total: 9650 });
  });
  it("parseMem computes used percent from MemAvailable", () => {
    expect(parseMem(MEM)).toBe(75);
  });
  it("rejects malformed input rather than returning NaN", () => {
    expect(() => parseCpu("garbage")).toThrow();
    expect(() => parseMem("MemTotal: 0 kB\nMemAvailable: 0 kB")).toThrow();
  });
});

describe("HostAdapter", () => {
  const files: Record<string, string> = { "/proc/stat": STAT1, "/proc/meminfo": MEM, "/proc/loadavg": "0.50 0.40 0.30 1/200 99\n" };
  const mk = (over = {}) => new HostAdapter({ id: "home", now: () => 5000, read: async (p) => { const v = files[p]; if (v === undefined) throw new Error("ENOENT " + p); return v; },
    statfs: async () => ({ blocks: 1000, bfree: 400, bavail: 300 }), ...over });

  it("first poll has no CPU reading (needs a delta) but has memory, disk and load", async () => {
    const rs = await mk().poll();
    const m = Object.fromEntries(rs.map((r) => [r.metric, r.value]));
    expect(m["host.cpu.used_pct"]).toBeUndefined();
    expect(m["host.memory.used_pct"]).toBe(75);
    expect(m["host.disk.used_pct"]).toBe(66.7); // used 600 of (600+300)
    expect(m["host.load.1m"]).toBe(0.5);
    expect(rs.every((r) => r.source === "home" && r.at === 5000)).toBe(true);
  });
  it("second poll reports CPU percent from the jiffy delta", async () => {
    const a = mk(); await a.poll();
    files["/proc/stat"] = STAT2;
    const m = Object.fromEntries((await a.poll()).map((r) => [r.metric, r.value]));
    // busy 1550 -> 2050 (+500), total 9650 -> 10550 (+900): 55.6%
    expect(m["host.cpu.used_pct"]).toBe(55.6);
    files["/proc/stat"] = STAT1;
  });
  it("uses the configured display name as the metric prefix", async () => {
    const m = (await mk({ name: "homeserver" }).poll()).map((r) => r.metric);
    expect(m).toContain("homeserver.memory.used_pct");
  });
  it("propagates read failures so the supervisor can open the breaker", async () => {
    await expect(mk({ read: async () => { throw new Error("EACCES"); } }).poll()).rejects.toThrow("EACCES");
  });
});

const VM = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                               10000.
Pages active:                            200000.
Pages inactive:                           90000.
Pages speculative:                         5000.
Pages purgeable:                           5000.
`;
describe("macOS host metrics", () => {
  it("parseVmStat counts free+inactive+speculative+purgeable as available", () => {
    // total 16384 * 400000 pages; available = 110000 pages -> used 72.5%
    expect(parseVmStat(VM, 16384 * 400000)).toBe(72.5);
    expect(() => parseVmStat("garbage", 1)).toThrow();
    expect(() => parseVmStat(VM, 0)).toThrow();
  });
  it("polls via os-style sources without touching /proc", async () => {
    let busy = 100, idle = 900;
    const a = new HostAdapter({ id: "mac", name: "laptop", now: () => 1, platform: "darwin",
      read: async () => { throw new Error("must not read /proc on macOS"); },
      statfs: async () => ({ blocks: 1000, bfree: 400, bavail: 300 }),
      darwin: { cpus: () => [{ times: { user: busy, nice: 0, sys: 0, idle, irq: 0 } }], totalmem: () => 16384 * 400000, load1: () => 2.5, vmStat: async () => VM } });
    const first = Object.fromEntries((await a.poll()).map((r) => [r.metric, r.value]));
    expect(first["laptop.cpu.used_pct"]).toBeUndefined();
    expect(first["laptop.memory.used_pct"]).toBe(72.5);
    expect(first["laptop.load.1m"]).toBe(2.5);
    expect(first["laptop.disk.used_pct"]).toBe(66.7);
    busy = 200; idle = 1000; // +100 busy, +100 idle -> 50%
    const second = Object.fromEntries((await a.poll()).map((r) => [r.metric, r.value]));
    expect(second["laptop.cpu.used_pct"]).toBe(50);
  });
});
