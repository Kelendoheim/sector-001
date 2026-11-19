import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import https from "node:https";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { HueAdapter } from "../src/adapters/hue.js";

// Real bridges rate-limit (HTTP 429). One poll is 8 GETs; the daemon also syncs for the event stream, so bursts must be avoided.
let dir = ""; let srv: https.Server; let port = 0;
let active = 0; let maxActive = 0; let total = 0; let limitNext = 0; let retryAfter: string | undefined; let alwaysLimit = false;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "hue-rate-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-subj", "/CN=fake", "-days", "2"], { stdio: "pipe" });
  srv = https.createServer({ key: readFileSync(join(dir, "k.pem")), cert: readFileSync(join(dir, "c.pem")) }, (req, res) => {
    total++; active++; maxActive = Math.max(maxActive, active); res.on("close", () => active--);
    setTimeout(() => {
      if (alwaysLimit || limitNext > 0) { limitNext--; res.writeHead(429, retryAfter ? { "retry-after": retryAfter } : {}); return res.end("SECRET-SERVER-TEXT"); }
      res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ errors: [], data: [] }));
    }, 15);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  port = (srv.address() as AddressInfo).port;
});
afterAll(() => { srv.closeAllConnections(); srv.close(); rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => { active = 0; maxActive = 0; total = 0; limitNext = 0; retryAfter = undefined; alwaysLimit = false; });
const mk = (o: object = {}) => new HueAdapter({ id: "hue", host: `127.0.0.1:${port}`, appKey: "k-0123456789abcdef", insecureTls: true, requestSpacingMs: 5, ...o });

describe("Hue request pacing and rate limits", () => {
  it("never has more than one request in flight during a sync", async () => {
    const a = mk(); await a.poll(); a.close();
    expect(total).toBe(8);
    expect(maxActive).toBe(1);
  });
  it("two overlapping polls share one sync (8 requests, not 16)", async () => {
    const a = mk(); await Promise.all([a.poll(), a.poll()]); a.close();
    expect(total).toBe(8);
  });
  it("retries once after a 429, honouring a short Retry-After", async () => {
    limitNext = 1; retryAfter = "0";
    const a = mk(); await expect(a.poll()).resolves.toBeDefined(); a.close();
    expect(total).toBe(9);
  });
  it("a persistent 429 becomes a fixed-text rate-limit error with no server text", async () => {
    alwaysLimit = true; retryAfter = "0";
    const a = mk();
    const e = await a.poll().then(() => undefined, (x: Error) => x); a.close();
    expect(e?.message).toMatch(/rate limiting/i);
    expect(e?.message).not.toMatch(/SECRET|127\.0\.0\.1|k-0123/);
    expect(total).toBeLessThanOrEqual(2); // first request + one retry, then stop; no hammering
  });
  it("caps an absurd Retry-After so one bad header cannot stall the adapter", async () => {
    alwaysLimit = true; retryAfter = "3600";
    const a = mk({ maxRetryWaitMs: 50 });
    const t = Date.now(); await a.poll().catch(() => undefined); a.close();
    expect(Date.now() - t).toBeLessThan(2000);
  });
});
