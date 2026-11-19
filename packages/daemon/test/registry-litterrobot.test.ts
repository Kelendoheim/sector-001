import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { buildAdapters, createAdapter } from "../src/registry.js";
import { GuardedAdapter } from "../src/adapters/breaker.js";

const env = { WHISKER_EMAIL: "someone@example.invalid", WHISKER_PASSWORD: "fake-password-123" };
const yaml = (extra = "") => `adapters:\n  - { id: cat, kind: litterrobot, email: "\${WHISKER_EMAIL}", password: "\${WHISKER_PASSWORD}", intervalMs: 120000${extra} }\n`;

describe("registry: litterrobot", () => {
  it("builds a guarded litterrobot adapter from config", () => {
    const [a] = buildAdapters(parseConfig(yaml(), env));
    expect(a).toBeInstanceOf(GuardedAdapter);
    expect(a!.kind).toBe("litterrobot");
  });
  it("credentials only via env interpolation: a missing env var is a named error", () => {
    expect(() => parseConfig(yaml(), {})).toThrow(/WHISKER_EMAIL/);
  });
  it("refuses a poll interval under 60s", () => {
    const c = parseConfig(`adapters:\n  - { id: cat, kind: litterrobot, email: "\${WHISKER_EMAIL}", password: "\${WHISKER_PASSWORD}", intervalMs: 5000 }\n`, env);
    expect(() => createAdapter(c.adapters[0]!)).toThrow(/60000/);
  });
  it("polling fails with the actionable auth-not-implemented message, as adapter.up=false when guarded", async () => {
    const c = parseConfig(yaml(), env);
    await expect(createAdapter(c.adapters[0]!).poll!()).rejects.toThrow(/not implemented/);
    const rs = await buildAdapters(c)[0]!.poll!();
    expect(rs).toEqual([expect.objectContaining({ metric: "adapter.up", value: false })]);
  });
});
