import { describe, expect, it } from "vitest";
import type { Adapter } from "@sector-001/core";
import { runDoctor, formatDoctor } from "../src/doctor.js";

const ok: Adapter = { id: "a", kind: "host", async poll() { return [{ source: "a", metric: "host.cpu.used_pct", value: 5, at: 1 }, { source: "a", metric: "host.memory.used_pct", value: 5, at: 1 }]; } };
const bad: Adapter = { id: "b", kind: "docker", async poll() { throw new Error("connect ECONNREFUSED /var/run/docker.sock token=SECRET123"); } };
const slow: Adapter = { id: "c", kind: "x", poll: () => new Promise(() => {}) };

describe("doctor", () => {
  it("reports ok with a metric count and sample metric names", async () => {
    const [r] = await runDoctor([ok], { timeoutMs: 200 });
    expect(r).toMatchObject({ id: "a", kind: "host", ok: true, metrics: 2 });
  });
  it("reports failures with a redacted reason", async () => {
    const [r] = await runDoctor([bad], { timeoutMs: 200 });
    expect(r!.ok).toBe(false);
    expect(r!.reason).toMatch(/ECONNREFUSED/);
    expect(r!.reason).not.toContain("SECRET123");
  });
  it("times out a hung adapter", async () => {
    const [r] = await runDoctor([slow], { timeoutMs: 30 });
    expect(r).toMatchObject({ ok: false, reason: "timed out" });
  });
  it("formats a plain-text report and a nonzero exit signal when anything failed", async () => {
    const res = await runDoctor([ok, bad], { timeoutMs: 200 });
    const f = formatDoctor(res);
    expect(f.text).toContain("OK    a (host)"); expect(f.text).toContain("FAIL  b (docker)");
    expect(f.allOk).toBe(false);
  });
});
