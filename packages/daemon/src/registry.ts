import type { Adapter } from "@sector-001/core";
import type { Config } from "./config.js";
import { SimAdapter } from "./sim.js";
import { HostAdapter } from "./adapters/host.js";
import { DockerAdapter } from "./adapters/docker.js";
import { UnifiAdapter } from "./adapters/unifi.js";
import { SamsungTvAdapter } from "./adapters/samsung-tv.js";
import { CastAdapter, type CastDevice } from "./adapters/cast.js";
import { RainbirdAdapter } from "./adapters/rainbird.js";
import { MeaterAdapter } from "./adapters/meater.js";
import { LitterRobotAdapter } from "./adapters/litterrobot.js";
import { CognitoSrpTokenProvider } from "./adapters/cognito-srp.js";
import { HueAdapter } from "./adapters/hue.js";
import { NanoleafAdapter } from "./adapters/nanoleaf.js";
import { PiholeAdapter } from "./adapters/pihole.js";
import { ProxmoxAdapter } from "./adapters/proxmox.js";
import { RoborockAdapter, RoborockGuard } from "./adapters/roborock.js";
import { GuardedAdapter, type GuardOptions } from "./adapters/breaker.js";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { findRoot } from "./paths.js";

const LITTERROBOT_MIN_INTERVAL_MS = 60_000;
const ROBOROCK_MIN_INTERVAL_MS = 30_000;
// Whisker's Cognito pool and public app client (no client secret), from pylitterbot session.py (base64 there; decoded here).
const WHISKER_POOL_ID = "us-east-1_rjhNnZVAm";
const WHISKER_CLIENT_ID = "4552ujeu3aic90nf8qn53levmn";

type AdapterCfg = Config["adapters"][number];

/** TLS pinning options shared by the infra adapters: caFile (preferred) or insecureTls. */
const tlsOpts = (c: AdapterCfg, caFile?: string) => ({ ca: caFile ? readFileSync(resolve(findRoot(process.cwd()), caFile), "utf8") : undefined, insecureTls: c.insecureTls === true });

/** One place that maps `kind` to an implementation. Adding a device means adding a case here. */
export function createAdapter(c: AdapterCfg): Adapter {
  const str = (k: string) => (typeof c[k] === "string" ? (c[k] as string) : undefined);
  switch (c.kind) {
    case "sim": return new SimAdapter({ id: c.id });
    case "host": return new HostAdapter({ id: c.id, name: str("name"), path: str("path") });
    case "docker": return new DockerAdapter({ id: c.id, socketPath: str("socketPath") });
    case "unifi": {
      const caFile = str("caFile");
      return new UnifiAdapter({
        id: c.id, baseUrl: str("baseUrl") ?? "", apiKey: str("apiKey") ?? "", site: str("site"), basePath: str("basePath"),
        ca: caFile ? readFileSync(resolve(findRoot(process.cwd()), caFile), "utf8") : undefined,
        insecureTls: c.insecureTls === true,
      });
    }
    case "samsung-tv": {
      // Commands are declared only when commands.enabled; token (SAMSUNG_TV_TOKEN) and mac come from config, never logged.
      const f = str("caFile"); const num = (k: string) => (typeof c[k] === "number" ? (c[k] as number) : undefined);
      return new SamsungTvAdapter({
        id: c.id, host: str("host") ?? "", port: num("port"), commandsEnabled: c.commands?.enabled === true,
        token: str("token"), mac: str("mac"), broadcast: str("broadcast"), controlPort: num("controlPort"), wolPort: num("wolPort"), ...tlsOpts(c, f),
      });
    }
    case "cast": {
      if (!Array.isArray(c.devices)) throw new Error(`adapter "${c.id}": cast needs devices: [{ host, label }]`);
      return new CastAdapter({ id: c.id, devices: c.devices as CastDevice[], commandsEnabled: c.commands?.enabled === true });
    }
    case "rainbird": {
      const num = (k: string) => (typeof c[k] === "number" ? (c[k] as number) : undefined);
      // Write opcodes exist only when commands.enabled; maxRunMinutes (default 15, cap 60) and minuteBudget (default 45) tune the safety limits.
      return new RainbirdAdapter({ id: c.id, host: str("host") ?? "", password: str("password") ?? "", commands: c.commands?.enabled === true, maxRunMinutes: num("maxRunMinutes"), minuteBudget: num("minuteBudget") });
    }
    case "meater": return new MeaterAdapter({ id: c.id, email: str("email") ?? "", password: str("password") ?? "", baseUrl: str("baseUrl") });
    case "litterrobot": {
      // Unofficial cloud API: long poll interval, Cognito SRP sign-in (adapters/cognito-srp.ts; offline-verified only). email/password are
      // ${WHISKER_EMAIL}/${WHISKER_PASSWORD} in the YAML; they are validated here but never emitted or logged.
      if (!str("email") || !str("password")) throw new Error(`adapter "${c.id}": litterrobot needs email: "\${WHISKER_EMAIL}" and password: "\${WHISKER_PASSWORD}"`);
      if (c.intervalMs < LITTERROBOT_MIN_INTERVAL_MS) throw new Error(`adapter "${c.id}": litterrobot intervalMs must be at least ${LITTERROBOT_MIN_INTERVAL_MS} (the cloud API is unofficial; poll politely)`);
      return new LitterRobotAdapter({ id: c.id, baseUrl: str("baseUrl"), tokens: new CognitoSrpTokenProvider({ username: str("email")!, password: str("password")!, poolId: WHISKER_POOL_ID, clientId: WHISKER_CLIENT_ID, endpoint: str("cognitoEndpoint") }), minIntervalMs: LITTERROBOT_MIN_INTERVAL_MS });
    }
    case "hue": { const f = str("caFile"); return new HueAdapter({ id: c.id, host: str("host") ?? "", appKey: str("appKey") ?? "", ca: f ? readFileSync(resolve(findRoot(process.cwd()), f), "utf8") : undefined, insecureTls: c.insecureTls === true, commandsEnabled: c.commands?.enabled === true }); }
    case "nanoleaf": return new NanoleafAdapter({ id: c.id, host: str("host") ?? "", token: str("token") ?? "", commandsEnabled: c.commands?.enabled === true });
    case "pihole": return new PiholeAdapter({ id: c.id, baseUrl: str("baseUrl") ?? "", password: str("password"), token: str("token"), apiVersion: c.apiVersion === 5 ? 5 : 6, ...tlsOpts(c, str("caFile")) });
    case "proxmox": return new ProxmoxAdapter({ id: c.id, baseUrl: str("baseUrl") ?? "", tokenId: str("tokenId") ?? "", tokenSecret: str("tokenSecret") ?? "", ...tlsOpts(c, str("caFile")) });
    case "roborock": {
      // Python sidecar on loopback (sidecar/roborock). intervalMs >= 30 s: the sidecar caches for 60 s and the vendor cloud rate-limits.
      if (c.intervalMs < ROBOROCK_MIN_INTERVAL_MS) throw new Error(`adapter "${c.id}": roborock intervalMs must be at least ${ROBOROCK_MIN_INTERVAL_MS}`);
      return new RoborockAdapter({ id: c.id, baseUrl: str("baseUrl") ?? "http://127.0.0.1:8008", token: str("token") ?? "" });
    }
    default: throw new Error(`adapter "${c.id}": unknown kind "${c.kind}"`);
  }
}

/** Unofficial cloud APIs get a much more patient breaker: open after 2 failures, cool down 5 min, doubling to 1 h. */
const guardOptions = (kind: string): GuardOptions =>
  kind === "litterrobot" ? { failThreshold: 2, baseCooldownMs: 300_000, maxCooldownMs: 3_600_000, timeoutMs: 15_000 }
  // A paced Hue sync is ~8 GETs plus a possible 429 retry, so it needs more than the default 8 s, and a rate-limited bridge needs a calm cooldown.
  : kind === "hue" ? { timeoutMs: 20_000, failThreshold: 3, baseCooldownMs: 30_000, maxCooldownMs: 300_000 }
  : {};

export function buildAdapters(cfg: Config, guard = true): Adapter[] {
  const list = cfg.adapters.length === 0 && cfg.mode === "demo" ? [{ id: "sim", kind: "sim", intervalMs: 2000 } as AdapterCfg] : cfg.adapters;
  return list.map((c) => {
    const a = createAdapter(c);
    if (!guard || c.kind === "sim") return a;
    return a instanceof RoborockAdapter ? new RoborockGuard(a) : new GuardedAdapter(a, guardOptions(c.kind));
  });
}
