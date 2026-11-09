import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DockerAdapter, normalizeName } from "../src/adapters/docker.js";

let srv: http.Server | undefined; let dir = "";
afterEach(() => { srv?.close(); srv = undefined; if (dir) rmSync(dir, { recursive: true, force: true }); dir = ""; });

let current: unknown = [];
function fake(body: unknown, status = 200): Promise<string> {
  current = body;
  dir = mkdtempSync(join(tmpdir(), "s001-"));
  const sock = join(dir, "d.sock");
  srv = http.createServer((req, res) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(req.url?.startsWith("/containers/json") ? JSON.stringify(current) : "{}");
  });
  return new Promise((r) => srv!.listen(sock, () => r(sock)));
}

describe("normalizeName", () => {
  it("strips the leading slash and makes the name metric-safe (no dots)", () => {
    expect(normalizeName("/my.app_1")).toBe("my-app_1");
  });
});

describe("DockerAdapter", () => {
  it("reports per-container up/down, health, and counts", async () => {
    const sock = await fake([
      { Names: ["/web"], State: "running", Status: "Up 3 hours" },
      { Names: ["/db"], State: "running", Status: "Up 3 hours (unhealthy)" },
      { Names: ["/old"], State: "exited", Status: "Exited (1) 2 hours ago" },
    ]);
    const rs = await new DockerAdapter({ id: "docker", socketPath: sock, now: () => 9 }).poll();
    const m = Object.fromEntries(rs.map((r) => [r.metric, r.value]));
    expect(m["docker.container.web.state"]).toBe("up");
    expect(m["docker.container.db.state"]).toBe("down");   // unhealthy counts as down
    expect(m["docker.container.old.state"]).toBe("down");
    expect(m["docker.containers.running"]).toBe(2);
    expect(m["docker.containers.total"]).toBe(3);
  });
  it("throws a clear error on a non-200 response", async () => {
    const sock = await fake({ message: "nope" }, 500);
    await expect(new DockerAdapter({ id: "docker", socketPath: sock }).poll()).rejects.toThrow(/500/);
  });
  it("throws when the socket does not exist", async () => {
    await expect(new DockerAdapter({ id: "docker", socketPath: "/nonexistent/x.sock" }).poll()).rejects.toThrow();
  });

  it("a container that disappears is reported once as gone, then no longer emitted", async () => {
    const sock = await fake([{ Names: ["/web"], State: "running", Status: "Up" }, { Names: ["/canary"], State: "running", Status: "Up" }]);
    const a = new DockerAdapter({ id: "docker", socketPath: sock });
    await a.poll();
    current = [{ Names: ["/web"], State: "running", Status: "Up" }];
    const second = Object.fromEntries((await a.poll()).map((r) => [r.metric, r.value]));
    expect(second["docker.container.canary.state"]).toBe("gone");
    expect(second["docker.container.web.state"]).toBe("up");
    const third = Object.fromEntries((await a.poll()).map((r) => [r.metric, r.value]));
    expect(third["docker.container.canary.state"]).toBeUndefined();
  });
});
