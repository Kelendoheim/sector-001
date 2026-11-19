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
import { GuardedAdapter } from "./adapters/breaker.js";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { findRoot } from "./paths.js";

type AdapterCfg = Config["adapters"][number];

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
    case "samsung-tv": return new SamsungTvAdapter({ id: c.id, host: str("host") ?? "", port: typeof c.port === "number" ? c.port : undefined });
    case "cast": {
      if (!Array.isArray(c.devices)) throw new Error(`adapter "${c.id}": cast needs devices: [{ host, label }]`);
      return new CastAdapter({ id: c.id, devices: c.devices as CastDevice[] });
    }
    case "rainbird": return new RainbirdAdapter({ id: c.id, host: str("host") ?? "", password: str("password") ?? "" });
    case "meater": return new MeaterAdapter({ id: c.id, email: str("email") ?? "", password: str("password") ?? "", baseUrl: str("baseUrl") });
    default: throw new Error(`adapter "${c.id}": unknown kind "${c.kind}"`);
  }
}

export function buildAdapters(cfg: Config, guard = true): Adapter[] {
  const list = cfg.adapters.length === 0 && cfg.mode === "demo" ? [{ id: "sim", kind: "sim", intervalMs: 2000 } as AdapterCfg] : cfg.adapters;
  return list.map((c) => { const a = createAdapter(c); return guard && c.kind !== "sim" ? new GuardedAdapter(a) : a; });
}
