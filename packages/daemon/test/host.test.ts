import { describe, expect, it } from "vitest";
import { HostAdapter, parseCpu, parseMem } from "../src/adapters/host.js";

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
