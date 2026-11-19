import { afterAll, beforeAll, describe, expect, it } from "vitest";
import https from "node:https";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { HueAdapter, pinnedFingerprint } from "../src/adapters/hue.js";
import { makeCert } from "./tls-helper.js";

// A real Hue bridge presents a LEAF cert signed by Signify's private CA, with its own id as CN (not the IP).
// `ca: <that leaf>` does not chain in Node (UNABLE_TO_VERIFY_LEAF_SIGNATURE), so the adapter must pin by fingerprint.
let seenReq = 0; let dir = ""; let leaf = ""; let leafKey = ""; let other = ""; let srv: https.Server; let port = 0;
const sh = (args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "hue-pin-"));
  sh(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-subj", "/CN=Fake Signify Root CA", "-days", "30"]);
  sh(["req", "-newkey", "rsa:2048", "-nodes", "-keyout", "leaf.key", "-out", "leaf.csr", "-subj", "/CN=001788fffe123456"]);
  sh(["x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "leaf.pem", "-days", "30"]);
  leaf = readFileSync(join(dir, "leaf.pem"), "utf8"); leafKey = readFileSync(join(dir, "leaf.key"), "utf8");
  other = makeCert("someone-else").cert;
  srv = https.createServer({ key: leafKey, cert: leaf }, (req, res) => {
    seenReq++;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ errors: [], data: req.url?.includes("/light") ? [] : [] }));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  port = (srv.address() as AddressInfo).port;
});
afterAll(() => { srv.close(); rmSync(dir, { recursive: true, force: true }); });

const mk = (o: { ca?: string; insecureTls?: boolean }) => new HueAdapter({ id: "hue", host: `127.0.0.1:${port}`, appKey: "k-0123456789abcdef", ...o });

describe("Hue certificate pinning", () => {
  it("pinnedFingerprint hashes the certificate and rejects non-PEM input", () => {
    expect(pinnedFingerprint(leaf)).toMatch(/^[0-9a-f]{64}$/);
    expect(pinnedFingerprint("not a cert")).toBeUndefined();
  });
  it("accepts a private-CA leaf when the pinned cert is that exact leaf", async () => {
    const a = mk({ ca: leaf });
    await expect(a.poll()).resolves.toBeDefined();
    a.close();
  });
  it("rejects a different certificate with a fixed-text pin error", async () => {
    seenReq = 0;
    const a = mk({ ca: other });
    await expect(a.poll()).rejects.toThrow(/not trusted \(CERT_PIN_MISMATCH\)/);
    await new Promise((r) => setTimeout(r, 100));
    expect(seenReq).toBe(0); // the app key header must never reach a server with the wrong certificate
    a.close();
  });
  it("with no pin and no insecureTls the private-CA leaf is refused", async () => {
    const a = mk({});
    await expect(a.poll()).rejects.toThrow(/not trusted/);
    a.close();
  });
});
