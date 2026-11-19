import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { buildAdapters, createAdapter } from "../src/registry.js";
import { GuardedAdapter } from "../src/adapters/breaker.js";

const env = { NANOLEAF_TOKEN: "FakeNanoleafToken0123456789abcdef" };
const yaml = (extra = "") => `adapters:\n  - { id: nl, kind: nanoleaf, host: "192.0.2.30", token: "\${NANOLEAF_TOKEN}", intervalMs: 30000${extra} }\n`;

describe("registry: nanoleaf", () => {
  it("builds a guarded adapter; the token only comes from env interpolation", () => {
    const [a] = buildAdapters(parseConfig(yaml(), env));
    expect(a).toBeInstanceOf(GuardedAdapter); expect(a!.kind).toBe("nanoleaf");
    expect(() => parseConfig(yaml(), {})).toThrow(/NANOLEAF_TOKEN/);
  });
  it("an empty token or a host with a scheme is refused", () => {
    expect(() => createAdapter(parseConfig(`adapters:\n  - { id: n, kind: nanoleaf, host: "192.0.2.30" }\n`, env).adapters[0]!)).toThrow(/token/i);
    expect(() => createAdapter(parseConfig(yaml().replace("192.0.2.30", "http://192.0.2.30"), env).adapters[0]!)).toThrow(/bare/);
  });
  it("commands are declared only when config commands.enabled is true", () => {
    expect(createAdapter(parseConfig(yaml(), env).adapters[0]!).commands).toBeUndefined();
    expect(createAdapter(parseConfig(yaml(", commands: { enabled: false }"), env).adapters[0]!).commands).toBeUndefined();
    const on = buildAdapters(parseConfig(yaml(", commands: { enabled: true, allow: [nanoleaf.set] }"), env))[0]!;
    expect(Object.keys(on.commands ?? {}).sort()).toEqual(["nanoleaf.effect", "nanoleaf.set"]);
  });
});
