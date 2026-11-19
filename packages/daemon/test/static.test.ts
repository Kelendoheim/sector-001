import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { Hub, buildServer } from "../src/server.js";
import { RulesEngine } from "../src/rules.js";

let app: FastifyInstance | undefined;
afterEach(async () => { await app?.close(); app = undefined; });

function site() {
  const d = mkdtempSync(join(tmpdir(), "s001-static-"));
  mkdirSync(join(d, "assets"));
  writeFileSync(join(d, "index.html"), "<html>INDEX</html>");
  writeFileSync(join(d, "assets", "a.js"), "console.log(1)");
  writeFileSync(join(d, "..", `${d.split("/").pop()}-secret.txt`), "SECRET");
  return d;
}
const mk = async (staticDir?: string, token?: string) => {
  const hub = new Hub({ mode: token ? "live" : "demo", token, engine: new RulesEngine([]) });
  app = await buildServer(hub, token, undefined, { staticDir });
  return app;
};

describe("static UI serving", () => {
  it("serves index, assets with types and security headers; API and healthz still work", async () => {
    const a = await mk(site());
    const i = await a.inject("/");
    expect(i.statusCode).toBe(200); expect(i.body).toContain("INDEX");
    expect(i.headers["content-security-policy"]).toContain("default-src 'self'");
    expect(i.headers["x-content-type-options"]).toBe("nosniff");
    const j = await a.inject("/assets/a.js");
    expect(j.headers["content-type"]).toContain("javascript");
    expect((await a.inject("/healthz")).json()).toEqual({ ok: true });
    expect((await a.inject("/api/snapshot")).json().type).toBe("snapshot");
  });
  it("falls back to index for SPA routes but 404s unknown files, api paths and non-GET", async () => {
    const a = await mk(site());
    expect((await a.inject("/some/route")).body).toContain("INDEX");
    expect((await a.inject("/missing.js")).statusCode).toBe(404);
    expect((await a.inject("/api/nope")).statusCode).toBe(404);
    expect((await a.inject({ method: "POST", url: "/x" })).statusCode).toBe(404);
  });
  it("cannot escape the directory", async () => {
    const d = site();
    const a = await mk(d);
    for (const u of ["/..%2f" + d.split("/").pop() + "-secret.txt", "/%2e%2e/%2e%2e/etc/passwd", "/..%5c..%5cetc/passwd", "/assets/..%2f..%2fpasswd", "/%00"]) {
      const r = await a.inject(u);
      expect(r.body, u).not.toContain("SECRET"); expect(r.body, u).not.toContain("root:");
    }
  });
  it("serves nothing without staticDir", async () => {
    const a = await mk(undefined);
    expect((await a.inject("/")).statusCode).toBe(404);
  });
  it("refuses to serve static files when a token is set", async () => {
    await expect(mk(site(), "abcdefghijklmnopqrstuv")).rejects.toThrow(/static/);
  });
});
