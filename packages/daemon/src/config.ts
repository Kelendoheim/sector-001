import { existsSync, readFileSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { Rule } from "@sector-001/core";
import { findRoot } from "./paths.js";

/** Per-adapter command policy. Absent means read-only; present but `enabled: false` is the same. */
export const CommandsConfig = z.object({
  enabled: z.boolean().default(false),
  allow: z.array(z.string().min(1)).default([]),
  rateLimit: z.object({ perMinute: z.number().int().min(1).max(600).default(10) }).default({ perMinute: 10 }),
  /** Only ever skips the confirm step for non-physical, low-risk commands. */
  autoConfirm: z.boolean().default(false),
});
export type CommandsConfig = z.infer<typeof CommandsConfig>;

const Adapter = z.object({ id: z.string().min(1), kind: z.string().min(1), intervalMs: z.number().int().min(500).default(5000), commands: CommandsConfig.optional() }).catchall(z.unknown());

export const Config = z.object({
  mode: z.enum(["demo", "live"]).default("demo"),
  server: z.object({
    host: z.string().default("127.0.0.1"),
    port: z.number().int().min(1).max(65535).default(8001),
    /** Required in live mode. Written as ${ENV_NAME} in the YAML. */
    token: z.string().optional(),
    /** Demo only. Allows a non-loopback bind (needed inside a container whose port is published to 127.0.0.1 only). Requires sim-only adapters. */
    exposeDemo: z.boolean().default(false),
    /** Demo only, token-less. Directory of the built UI to serve from the same port. */
    staticDir: z.string().min(1).optional(),
  }).default({ host: "127.0.0.1", port: 8001, exposeDemo: false }),
  /** SQLite history under data/ (gitignored). retentionDays 0 keeps everything. */
  history: z.object({
    enabled: z.boolean().default(true),
    path: z.string().default("data/history.sqlite"),
    retentionDays: z.number().min(0).max(3650).default(30),
    minIntervalMs: z.number().int().min(0).default(10_000),
  }).default({ enabled: true, path: "data/history.sqlite", retentionDays: 30, minIntervalMs: 10_000 }),
  /** Append-only audit trail of commands, under gitignored data/. */
  audit: z.object({
    path: z.string().default("data/audit.log"),
    /** Rotate the live file at this size; rotated files are audit.log.1 .. audit.log.<keep>. */
    maxBytes: z.number().int().min(1024).default(5 * 1024 * 1024),
    keep: z.number().int().min(1).max(100).default(5),
  }).default({ path: "data/audit.log", maxBytes: 5 * 1024 * 1024, keep: 5 }),
  adapters: z.array(Adapter).default([]),
  rules: z.array(Rule).default([]),
});
export type Config = z.infer<typeof Config>;

/** Replace ${VAR} with env values. Throws naming the variable, never printing a value. */
export function interpolate(raw: string, env: NodeJS.ProcessEnv): string {
  return raw.replace(/\$\{([A-Z0-9_]+)\}/g, (_m, name: string) => {
    const v = env[name];
    if (v === undefined || v === "") throw new Error(`config references \${${name}} but that environment variable is not set`);
    return v;
  });
}

export function parseConfig(raw: string, env: NodeJS.ProcessEnv): Config {
  const cfg = Config.parse(parse(interpolate(raw, env)) ?? {});
  const loopback = ["127.0.0.1", "::1", "localhost"].includes(cfg.server.host);
  if (cfg.server.staticDir && (cfg.mode === "live" || cfg.server.token)) throw new Error("server.staticDir is demo-only and token-less; the daemon does not serve the UI in live mode");
  if (cfg.mode === "demo" && !loopback) {
    // The only way off loopback: explicit opt-in, simulated data only, no commands. Nothing real can be exposed.
    if (!cfg.server.exposeDemo) throw new Error("demo mode binds to loopback unless server.exposeDemo is true (container use)");
    if (cfg.adapters.length === 0 || cfg.adapters.some((a) => a.kind !== "sim")) throw new Error("server.exposeDemo allows only simulated (kind: sim) adapters");
    if (cfg.adapters.some((a) => a.commands?.enabled)) throw new Error("server.exposeDemo does not allow commands");
  }
  if (cfg.mode === "live") {
    if (cfg.server.exposeDemo) throw new Error("server.exposeDemo is for demo mode only");
    if (!cfg.server.token || cfg.server.token.length < 16) throw new Error("live mode requires server.token of at least 16 characters");
    if (cfg.server.host !== "127.0.0.1" && cfg.server.host !== "::1" && cfg.server.host !== "localhost")
      throw new Error("live mode binds to loopback only; use an SSH tunnel or an authenticating reverse proxy for remote access");
  }
  return cfg;
}

export function loadConfig(path: string, env: NodeJS.ProcessEnv): Config {
  return parseConfig(readFileSync(path, "utf8"), env);
}

export function configPath(env: NodeJS.ProcessEnv, exists: (p: string) => boolean = existsSync, cwd = process.cwd()): string | undefined {
  const explicit = env.SECTOR_CONFIG;
  if (explicit) {
    const p = resolvePath(findRoot(cwd, exists), explicit);
    if (!exists(p)) throw new Error(`SECTOR_CONFIG points to ${explicit} but that file was not found`);
    return p;
  }
  const def = join(findRoot(cwd, exists), "config", "config.yaml");
  return exists(def) ? def : undefined;
}

/** Explicit SECTOR_CONFIG must exist; only the implicit default path may fall back to demo defaults. */
export function resolveConfig(env: NodeJS.ProcessEnv, exists: (p: string) => boolean = existsSync, cwd = process.cwd()): Config {
  const p = configPath(env, exists, cwd);
  return p ? loadConfig(p, env) : parseConfig("", env);
}
