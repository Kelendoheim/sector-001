import { describe, expect, it } from "vitest";
import { redact } from "../src/doctor.js";
import { parseConfig } from "../src/config.js";

describe("secret handling", () => {
  it("config never contains a literal key: it is injected from the environment", () => {
    const cfg = parseConfig("adapters:\n  - { id: u, kind: unifi, baseUrl: https://x, apiKey: ${UNIFI_API_KEY} }", { UNIFI_API_KEY: "abc123SECRETvalue" });
    expect(cfg.adapters[0]!.apiKey).toBe("abc123SECRETvalue");
  });
  it("a missing key names the variable, not a value", () => {
    expect(() => parseConfig("adapters:\\n  - { id: u, kind: unifi, apiKey: ${UNIFI_API_KEY} }", {})).toThrow(/UNIFI_API_KEY/);
  });
  it("doctor redaction strips key/token/authorization values and URL credentials", () => {
    expect(redact("failed X-API-KEY: abc123SECRET at https://admin:hunter2@10.0.0.1/x")).not.toMatch(/abc123SECRET|hunter2/);
    expect(redact("Authorization: Bearer abc123SECRET")).not.toContain("abc123SECRET");
  });
});
