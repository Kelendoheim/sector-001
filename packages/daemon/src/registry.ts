import type { Adapter } from "@sector-001/core";
import type { Config } from "./config.js";
import { SimAdapter } from "./sim.js";
import { HostAdapter } from "./adapters/host.js";
import { DockerAdapter } from "./adapters/docker.js";
import { GuardedAdapter } from "./adapters/breaker.js";

type AdapterCfg = Config["adapters"][number];

/** One place that maps `kind` to an implementation. Adding a device means adding a case here. */
export function createAdapter(c: AdapterCfg): Adapter {
  const str = (k: string) => (typeof c[k] === "string" ? (c[k] as string) : undefined);
  switch (c.kind) {
    case "sim": return new SimAdapter({ id: c.id });
    case "host": return new HostAdapter({ id: c.id, name: str("name"), path: str("path") });
    case "docker": return new DockerAdapter({ id: c.id, socketPath: str("socketPath") });
    default: throw new Error(`adapter "${c.id}": unknown kind "${c.kind}"`);
  }
}

export function buildAdapters(cfg: Config, guard = true): Adapter[] {
  const list = cfg.adapters.length === 0 && cfg.mode === "demo" ? [{ id: "sim", kind: "sim", intervalMs: 2000 } as AdapterCfg] : cfg.adapters;
  return list.map((c) => { const a = createAdapter(c); return guard && c.kind !== "sim" ? new GuardedAdapter(a) : a; });
}
