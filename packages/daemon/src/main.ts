import { resolveConfig } from "./config.js";
import { findRoot, loadDotEnv } from "./paths.js";
import { RulesEngine } from "./rules.js";
import { Hub, buildServer } from "./server.js";
import { buildAdapters } from "./registry.js";
import { DEFAULT_RULES } from "./default-rules.js";
import { startSubscriptions } from "./subscribe.js";
import { HistoryStore } from "./history.js";
import { resolve } from "node:path";

async function main() {
  loadDotEnv(findRoot(process.cwd()), process.env);
  const cfg = resolveConfig(process.env);
  const rules = cfg.rules.length ? cfg.rules : DEFAULT_RULES;
  const root = findRoot(process.cwd());
  const history = cfg.history.enabled ? new HistoryStore({ ...cfg.history, path: resolve(root, cfg.history.path) }) : undefined;
  history?.prune();
  const pruneTimer = history ? setInterval(() => { try { history.prune(); } catch (e) { console.error(`[history] prune failed: ${(e as Error).message}`); } }, 3_600_000) : undefined;
  const hub = new Hub({ mode: cfg.mode, token: cfg.server.token, engine: new RulesEngine(rules), history });
  const adapters = buildAdapters(cfg);
  const intervals = adapters.map((ad) => {
    const ms = cfg.adapters.find((c) => c.id === ad.id)?.intervalMs ?? 2000;
    const run = () => ad.poll?.().then((rs) => rs.forEach((r) => hub.ingest(r))).catch((e) => console.error(`[${ad.id}] poll failed: ${(e as Error).message}`));
    run();
    return setInterval(run, ms);
  });
  // Push-capable adapters also stream via subscribe(); the poll above remains the periodic resync.
  const stopSubs = startSubscriptions(adapters, (r) => hub.ingest(r));
  const app = await buildServer(hub, cfg.server.token);
  await app.listen({ host: cfg.server.host, port: cfg.server.port });
  console.log(`sector-001 ${cfg.mode} mode listening on ${cfg.server.host}:${cfg.server.port}`);
  const stop = async () => { intervals.forEach(clearInterval); stopSubs(); clearInterval(pruneTimer); history?.close(); await app.close(); for (const a of adapters) await a.close?.(); process.exit(0); };
  process.on("SIGINT", stop); process.on("SIGTERM", stop);
}
main().catch((e) => { console.error((e as Error).message); process.exit(1); });
