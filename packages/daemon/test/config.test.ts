import { describe, expect, it } from "vitest";
import { interpolate, parseConfig } from "../src/config.js";

describe("config", () => {
  it("interpolates env vars and names the missing one without leaking values", () => {
    expect(interpolate("k: ${A_B}", { A_B: "x" })).toBe("k: x");
    expect(() => interpolate("k: ${MISSING}", {})).toThrow(/MISSING/);
  });
  it("applies demo defaults to an empty file", () => {
    const c = parseConfig("", {});
    expect(c.mode).toBe("demo");
    expect(c.server).toEqual({ host: "127.0.0.1", port: 8001 });
  });
  it("live mode requires a long token", () => {
    expect(() => parseConfig("mode: live\nserver: { token: short }", {})).toThrow(/token/);
    expect(parseConfig("mode: live\nserver: { token: abcdefghijklmnopqrstuv }", {}).mode).toBe("live");
  });
  it("live mode refuses a non-loopback bind", () => {
    expect(() => parseConfig("mode: live\nserver: { host: 0.0.0.0, token: abcdefghijklmnopqrstuv }", {})).toThrow(/loopback/);
  });
  it("validates rules", () => {
    expect(() => parseConfig("rules: [{ id: x }]", {})).toThrow();
  });
  it("token comes from the environment", () => {
    const c = parseConfig("mode: live\nserver: { token: ${SECTOR_TOKEN} }", { SECTOR_TOKEN: "a".repeat(20) });
    expect(c.server.token).toHaveLength(20);
  });
});
