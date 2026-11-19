import { mkdtempSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Adapter } from "@sector-001/core";
import { recordAdapter, parseRecordArgs } from "../src/record.js";

const cfg = { mode: "live", server: { host: "127.0.0.1", port: 1, token: "tok-0123456789abcdef" }, rules: [], adapters: [{ id: "u", kind: "unifi", intervalMs: 1000, apiKey: "KEY-secret-777", baseUrl: "https://10.1.2.3" }] } as never;
const fake: Adapter = { id: "u", kind: "unifi", async poll() { return [
  { source: "u", metric: "unifi.device.aa:bb:cc:dd:ee:ff.state", value: "online", at: 1 },
  { source: "u", metric: "unifi.wlan.ssid", value: "MyHomeNet", at: 1, tags: { ip: "10.1.2.3" } },
  { source: "u", metric: "unifi.clients.total", value: 12, at: 1 },
]; } };

describe("recordAdapter", () => {
  it("writes a scrubbed fixture with a review notice and no secrets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rec-"));
    const r = await recordAdapter(fake, cfg, { outDir: dir, now: () => new Date("2026-01-02T03:04:05Z") });
    expect(r.file.startsWith(dir)).toBe(true);
    expect((statSync(r.file).mode & 0o777)).toBe(0o600);
    const text = readFileSync(r.file, "utf8");
    for (const bad of ["MyHomeNet", "10.1.2.3", "aa:bb:cc:dd:ee:ff", "KEY-secret-777"]) expect(text).not.toContain(bad);
    const j = JSON.parse(text);
    expect(j.scrubbed).toBe(true);
    expect(j.notice).toMatch(/review/i);
    expect(j.adapter).toEqual({ id: "u", kind: "unifi" });
    expect(j.readings).toHaveLength(3);
    expect(j.readings[2]).toMatchObject({ metric: "unifi.clients.total", value: 12 });
    expect(readdirSync(dir)).toHaveLength(1);
  });
  it("propagates poll failures with a redacted message and writes nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rec-"));
    const bad: Adapter = { id: "u", kind: "unifi", async poll() { throw new Error("boom token=SECRET123"); } };
    await expect(recordAdapter(bad, cfg, { outDir: dir })).rejects.toThrow(/boom token=\[redacted\]/);
    expect(readdirSync(dir)).toHaveLength(0);
  });
  it("refuses adapters without poll", async () => {
    await expect(recordAdapter({ id: "u", kind: "x" }, cfg, { outDir: tmpdir() })).rejects.toThrow(/poll/);
  });
});

describe("parseRecordArgs", () => {
  it("parses id and --out", () => {
    expect(parseRecordArgs(["unifi", "--out", "x"])).toEqual({ id: "unifi", out: "x" });
    expect(parseRecordArgs(["--out=y", "tv"])).toEqual({ id: "tv", out: "y" });
    expect(parseRecordArgs(["--", "tv"])).toEqual({ id: "tv" });
    expect(() => parseRecordArgs([])).toThrow(/usage/);
  });
});
