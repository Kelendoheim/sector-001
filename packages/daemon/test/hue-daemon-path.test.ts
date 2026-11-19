import { afterAll, beforeAll, describe, expect, it } from "vitest";
import https from "node:https";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Reading } from "@sector-001/core";
import { HueAdapter } from "../src/adapters/hue.js";
import { GuardedAdapter } from "../src/adapters/breaker.js";

// The daemon's real path: pinned private-CA leaf + GuardedAdapter + poll AND the SSE subscribe running at the same time.
let dir = ""; let leaf = ""; let key = ""; let srv: https.Server; let port = 0; let open = 0; let maxOpen = 0;
const sh = (a: string[]) => execFileSync("openssl", a, { cwd: dir, stdio: "pipe" });
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "hue-dp-"));
  sh(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-subj", "/CN=Fake Root", "-days", "30"]);
  sh(["req", "-newkey", "rsa:2048", "-nodes", "-keyout", "leaf.key", "-out", "leaf.csr", "-subj", "/CN=001788fffe123456"]);
  sh(["x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "leaf.pem", "-days", "30"]);
  leaf = readFileSync(join(dir, "leaf.pem"), "utf8"); key = readFileSync(join(dir, "leaf.key"), "utf8");
  srv = https.createServer({ key, cert: leaf }, (req, res) => {
    open++; maxOpen = Math.max(maxOpen, open); res.on("close", () => open--);
    if (req.url?.startsWith("/eventstream")) { res.writeHead(200, { "content-type": "text/event-stream" }); res.write(": hi\n\n"); return; } // stays open
    res.setHeader("content-type", "application/json");
    const type = req.url?.split("/").pop();
    const data = type === "light" ? [{ id: "l1", owner: { rid: "d1", rtype: "device" }, metadata: { name: "Lamp" }, on: { on: true }, dimming: { brightness: 50 } }]
      : type === "device" ? [{ id: "d1", metadata: { name: "Lamp" }, services: [{ rid: "l1", rtype: "light" }] }] : [];
    res.end(JSON.stringify({ errors: [], data }));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  port = (srv.address() as AddressInfo).port;
});
afterAll(() => { srv.closeAllConnections(); srv.close(); rmSync(dir, { recursive: true, force: true }); });

describe("Hue through the daemon path", () => {
  it("poll succeeds while the event stream is open on the same pinned agent", async () => {
    const inner = new HueAdapter({ id: "hue", host: `127.0.0.1:${port}`, appKey: "k-0123456789abcdef", ca: leaf });
    const g = new GuardedAdapter(inner);
    const got: Reading[] = [];
    const off = g.subscribe!((r) => got.push(r));
    await new Promise((r) => setTimeout(r, 300));
    const rs = await g.poll();
    const up = rs.find((r) => r.metric === "adapter.up");
    expect(up?.value, JSON.stringify(rs.slice(0, 3))).toBe(true);
    expect(rs.some((r) => r.metric.startsWith("hue.lights."))).toBe(true);
    off(); inner.close();
  });
});
