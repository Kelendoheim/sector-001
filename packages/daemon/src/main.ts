import { existsSync } from "node:fs";
import { loadConfig, parseConfig, type Config } from "./config.js";
import { RulesEngine } from "./rules.js";
import { Hub, buildServer } from "./server.js";
import { SimAdapter } from "./sim.js";
import type { Adapter } from "@sector-001/core";
import { DEFAULT_RULES } from "./default-rules.js";

function build(cfg: Config): Adapter[] {
  const out: Adapter[] = [];
  if (cfg.mode === "demo" && cfg.adapters.length === 0) out.push(new SimAdapter());
  for (const a of cfg.adapters) {
    if (a.kind === "sim") out.push(new SimAdapter({ id: a.id }));
    else throw new Error(`adapter "${a.id}": unknown kind "${a.kind}"`);
  }
  return out;
}

async function main() {
  const path = process.env.SECTOR_CONFIG ?? "config/config.yaml";
  const cfg = existsSync(path) ? loadConfig(path, process.env) : parseConfig("", process.env);
  const rules = cfg.rules.length ? cfg.rules : DEFAULT_RULES;
  const hub = new Hub({ mode: cfg.mode, token: cfg.server.token, engine: new RulesEngine(rules) });
  const adapters = build(cfg);
  const intervals = adapters.map((ad) => {
    const ms = cfg.adapters.find((c) => c.id === ad.id)?.intervalMs ?? 2000;
    const run = () => ad.poll?.().then((rs) => rs.forEach((r) => hub.ingest(r))).catch((e) => console.error(`[${ad.id}] poll failed: ${(e as Error).message}`));
    run();
    return setInterval(run, ms);
  });
  const app = await buildServer(hub, cfg.server.token);
  await app.listen({ host: cfg.server.host, port: cfg.server.port });
  console.log(`sector-001 ${cfg.mode} mode listening on ${cfg.server.host}:${cfg.server.port}`);
  const stop = async () => { intervals.forEach(clearInterval); await app.close(); for (const a of adapters) await a.close?.(); process.exit(0); };
  process.on("SIGINT", stop); process.on("SIGTERM", stop);
}
main().catch((e) => { console.error((e as Error).message); process.exit(1); });
