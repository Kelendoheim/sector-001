import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findRoot, loadDotEnv } from "../src/paths.js";
import { resolveConfig } from "../src/config.js";

let dir = "";
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = ""; });
const mkRoot = () => { dir = mkdtempSync(join(tmpdir(), "s001-root-")); writeFileSync(join(dir, "pnpm-workspace.yaml"), "packages: []\n"); mkdirSync(join(dir, "packages/daemon"), { recursive: true }); mkdirSync(join(dir, "config")); return dir; };

describe("findRoot", () => {
  it("walks up from a workspace package to the repo root", () => {
    const r = mkRoot();
    expect(findRoot(join(r, "packages/daemon"))).toBe(r);
  });
  it("falls back to the start directory outside a workspace", () => {
    dir = mkdtempSync(join(tmpdir(), "s001-none-"));
    expect(findRoot(dir)).toBe(dir);
  });
});

describe("loadDotEnv", () => {
  it("loads .env values without overriding variables already set", () => {
    const r = mkRoot(); writeFileSync(join(r, ".env"), "A_KEY=from-file\nB_KEY=from-file\n");
    const env: NodeJS.ProcessEnv = { B_KEY: "already" };
    loadDotEnv(r, env);
    expect(env.A_KEY).toBe("from-file"); expect(env.B_KEY).toBe("already");
  });
  it("is a no-op when there is no .env", () => {
    const r = mkRoot(); const env: NodeJS.ProcessEnv = {};
    expect(() => loadDotEnv(r, env)).not.toThrow(); expect(Object.keys(env)).toEqual([]);
  });
});

describe("resolveConfig from a package directory", () => {
  it("finds <root>/config/config.yaml even when the cwd is packages/daemon", () => {
    const r = mkRoot(); writeFileSync(join(r, "config/config.yaml"), "server: { port: 8123 }\n");
    expect(resolveConfig({}, undefined, join(r, "packages/daemon")).server.port).toBe(8123);
  });
});
