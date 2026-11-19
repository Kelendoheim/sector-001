import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { buildAdapters, createAdapter } from "../src/registry.js";
import { GuardedAdapter } from "../src/adapters/breaker.js";

const env = { HUE_APP_KEY: "fake-hue-app-key-0123456789" };
const yaml = (extra = "") => `adapters:\n  - { id: hue, kind: hue, host: "192.0.2.10", appKey: "\${HUE_APP_KEY}", intervalMs: 10000${extra} }\n`;

describe("registry: hue", () => {
  it("builds a guarded hue adapter from config", () => {
    const [a] = buildAdapters(parseConfig(yaml(), env));
    expect(a).toBeInstanceOf(GuardedAdapter); expect(a!.kind).toBe("hue");
  });
  it("the app key only comes from env interpolation: a missing var is a named error", () => {
    expect(() => parseConfig(yaml(), {})).toThrow(/HUE_APP_KEY/);
  });
  it("an empty key or a host with a scheme is refused", () => {
    expect(() => createAdapter(parseConfig(`adapters:\n  - { id: h, kind: hue, host: "192.0.2.10" }\n`, env).adapters[0]!)).toThrow(/appKey/);
    expect(() => createAdapter(parseConfig(yaml().replace("192.0.2.10", "https://192.0.2.10"), env).adapters[0]!)).toThrow(/bare/);
  });
});
