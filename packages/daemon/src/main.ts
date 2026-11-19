import { resolveConfig } from "./config.js";
import { findRoot, loadDotEnv } from "./paths.js";
import { RulesEngine } from "./rules.js";
import { Hub, buildServer } from "./server.js";
import { buildAdapters } from "./registry.js";
import { DEFAULT_RULES } from "./default-rules.js";
import { startSubscriptions } from "./subscribe.js";
import { HistoryStore } from "./history.js";
import { dirname, join, resolve } from "node:path";
import { ProposalStore } from "./commands/proposals.js";
import { AuditLog } from "./commands/audit.js";
import { CommandService } from "./commands/service.js";
import { Automation } from "./commands/automation.js";

/** Values that must never reach the audit log: the server token and every non-trivial string in adapter config except ids. */
function collectSecrets(cfg: ReturnType<typeof resolveConfig>, env: NodeJS.ProcessEnv): string[] {
  const out = new Set<string>();
  if (cfg.server.token) out.add(cfg.server.token);
  for (const a of cfg.adapters) for (const [k, v] of Object.entries(a)) if (typeof v === "string" && v.length >= 6 && /key|token|pass|secret|cred/i.test(k)) out.add(v);
  for (const [k, v] of Object.entries(env)) if (v && v.length >= 8 && /key|token|pass|secret/i.test(k)) out.add(v);
  return [...out];
}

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
  const audit = new AuditLog(resolve(root, cfg.audit.path), { secrets: collectSecrets(cfg, process.env), maxBytes: cfg.audit.maxBytes, keep: cfg.audit.keep, hmacKey: process.env.AUDIT_HMAC_KEY || undefined });
  audit.checkIntegrity(); // warns and records audit.integrity if broken; never blocks startup
  const policy = Object.fromEntries(cfg.adapters.filter((c) => c.commands).map((c) => [c.id, c.commands!]));
  const commands = new CommandService({ mode: cfg.mode, adapters, policy, audit, store: new ProposalStore(join(dirname(resolve(root, cfg.audit.path)), "proposals.json")), publish: (m) => hub.publish(m) });
  const automation = new Automation(rules, commands);
  hub.onAlert = (a) => { automation.handle(a).catch((e) => console.error(`[automation] ${(e as Error).message}`)); };
  const sweepTimer = setInterval(() => commands.sweep(), 15_000);
  const stopSubs = startSubscriptions(adapters, (r) => hub.ingest(r)); // push-capable adapters also stream; polling stays as resync
  const app = await buildServer(hub, cfg.server.token, { commands, audit }, { staticDir: cfg.server.staticDir ? resolve(root, cfg.server.staticDir) : undefined });
  await app.listen({ host: cfg.server.host, port: cfg.server.port });
  console.log(`sector-001 ${cfg.mode} mode listening on ${cfg.server.host}:${cfg.server.port}`);
  const stop = async () => { intervals.forEach(clearInterval); clearInterval(pruneTimer); clearInterval(sweepTimer); stopSubs(); history?.close(); await app.close(); for (const a of adapters) await a.close?.(); process.exit(0); };
  process.on("SIGINT", stop); process.on("SIGTERM", stop);
}
main().catch((e) => { console.error((e as Error).message); process.exit(1); });
