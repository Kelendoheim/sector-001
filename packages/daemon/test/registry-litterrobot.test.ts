import http from "node:http";
import type { AddressInfo } from "node:net";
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
  it("wires the Cognito SRP provider: polling signs in against the overridden endpoint, never real AWS", async () => {
    const calls: string[] = [];
    const srv = http.createServer((req, res) => { calls.push(String(req.headers["x-amz-target"])); res.writeHead(400, { "content-type": "application/x-amz-json-1.1" }); res.end(JSON.stringify({ __type: "NotAuthorizedException", message: "SERVER-TEXT" })); });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    try {
      const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`;
      const c = parseConfig(yaml(`, cognitoEndpoint: "${url}"`), env);
      const e: Error = await createAdapter(c.adapters[0]!).poll!().then(() => { throw new Error("x"); }, (x) => x);
      expect(calls).toEqual(["AWSCognitoIdentityProviderService.InitiateAuth"]);
      expect(e.message).toMatch(/WHISKER_PASSWORD/); expect(e.message).not.toMatch(/SERVER-TEXT|not implemented/i);
      const rs = await buildAdapters(c)[0]!.poll!();
      expect(rs).toEqual([expect.objectContaining({ metric: "adapter.up", value: false })]);
    } finally { await new Promise<void>((r) => srv.close(() => r())); }
  });
  it("refuses a non-loopback http cognitoEndpoint", () => {
    const c = parseConfig(yaml(`, cognitoEndpoint: "http://cognito.example.com/"`), env);
    expect(() => createAdapter(c.adapters[0]!)).toThrow(/https/);
  });
});
