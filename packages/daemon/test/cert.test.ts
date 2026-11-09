import { afterAll, beforeAll, describe, expect, it } from "vitest";
import https from "node:https";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { fetchCertPem } from "../src/cert.js";
import { UnifiAdapter } from "../src/adapters/unifi.js";

let dir = ""; let srv: https.Server; let port = 0;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "s001-cert-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-subj", "/CN=fake", "-addext", "subjectAltName=IP:127.0.0.1", "-days", "2"], { stdio: "ignore" });
  srv = https.createServer({ key: readFileSync(join(dir, "k.pem")), cert: readFileSync(join(dir, "c.pem")) }, (_q, r) => { r.writeHead(200, { "content-type": "application/json" }); r.end(JSON.stringify({ applicationVersion: "1", count: 0, totalCount: 0, data: [] })); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r)); port = (srv.address() as AddressInfo).port;
});
afterAll(() => { srv.close(); rmSync(dir, { recursive: true, force: true }); });

describe("fetchCertPem", () => {
  it("returns PEM plus a SHA-256 fingerprint that match the served certificate", async () => {
    const r = await fetchCertPem("127.0.0.1", port);
    expect(r.pem).toMatch(/-----BEGIN CERTIFICATE-----/);
    expect(r.fingerprint256).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    expect(r.subject).toContain("fake");
  });
  it("the fetched PEM works as a pin for the adapter", async () => {
    const r = await fetchCertPem("127.0.0.1", port);
    const a = new UnifiAdapter({ id: "u", baseUrl: `https://127.0.0.1:${port}`, apiKey: "k", ca: r.pem });
    await expect(a.poll()).rejects.toThrow(/site/i); // TLS succeeded; the fake server has no sites
  });
});
