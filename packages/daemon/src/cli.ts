import { resolveConfig } from "./config.js";
import { findRoot, loadDotEnv } from "./paths.js";
import { fetchCertPem } from "./cert.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { buildAdapters } from "./registry.js";
import { runDoctor, formatDoctor } from "./doctor.js";
import { pairSamsungTv } from "./adapters/samsung-tv.js";
import { parseRecordArgs, recordAdapter } from "./record.js";

async function pinCert(host: string | undefined, port: number) {
  if (!host) { console.error("usage: bridge pin-cert <host> [port]"); process.exit(2); }
  const c = await fetchCertPem(host, port);
  const root = findRoot(process.cwd());
  const out = join(root, "config", `${host.replace(/[^A-Za-z0-9.-]/g, "_")}.pem`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, c.pem, { mode: 0o600 });
  console.log(`Certificate presented by ${host}:${port}`);
  console.log(`  SHA-256 fingerprint: ${c.fingerprint256}`);
  console.log(`  Subject: ${c.subject}`);
  console.log(`  Valid until: ${c.validTo}`);
  console.log(`Saved to ${out} (gitignored).`);
  console.log("Compare the fingerprint with the one your console shows (UniFi OS > Settings > Control Plane > Console), then set caFile in config.yaml.");
}

async function record(args: string[]) {
  const { id, out } = parseRecordArgs(args);
  const root = findRoot(process.cwd());
  loadDotEnv(root, process.env);
  const cfg = resolveConfig(process.env);
  const cfgAd = cfg.adapters.find((a) => a.id === id);
  if (!cfgAd) throw new Error(`no adapter with id "${id}" in the config (have: ${cfg.adapters.map((a) => a.id).join(", ") || "none"})`);
  // Unguarded on purpose, like doctor: we want the raw failure and one real poll.
  const adapter = buildAdapters({ ...cfg, adapters: [cfgAd] }, false)[0]!;
  try {
    const r = await recordAdapter(adapter, cfg, { outDir: out ? resolve(out) : join(root, "captures") });
    console.log(`Captured ${r.count} readings from ${id} -> ${r.file}`);
    console.log(`Scrubbed: ${JSON.stringify(r.stats)}`);
    console.log("This is a best-effort scrubbed capture. REVIEW IT BY HAND before committing it as a fixture (captures/ is gitignored).");
  } finally { await adapter.close?.(); }
}

/** One-time Samsung pairing: the TV shows an Allow prompt; the issued token is printed once for you to put in .env (never stored by the daemon). */
async function tvPair(host: string | undefined, args: string[]) {
  if (!host) { console.error("usage: bridge tv-pair <host> [--insecure]"); process.exit(2); }
  console.log(`Connecting to ${host}:8002. Look at the TV and choose Allow within 60 seconds...`);
  const token = await pairSamsungTv({ host, insecureTls: args.includes("--insecure") });
  console.log("Paired. Add this line to your gitignored .env (never commit or paste it anywhere):");
  console.log(`SAMSUNG_TV_TOKEN=${token}`);
}

async function main() {
  const cmd = process.argv[2];
  if (cmd === "pin-cert") return pinCert(process.argv[3], Number(process.argv[4] ?? 443));
  if (cmd === "tv-pair") return tvPair(process.argv[3], process.argv.slice(4));
  if (cmd === "record") return record(process.argv.slice(3));
  if (cmd !== "doctor") { console.error("usage: bridge doctor | bridge record <adapterId> [--out dir] | bridge pin-cert <host> [port] | bridge tv-pair <host> [--insecure]"); process.exit(2); }
  loadDotEnv(findRoot(process.cwd()), process.env);
  const cfg = resolveConfig(process.env);
  // Unguarded on purpose: doctor should see the raw failure, not the breaker's summary.
  const { text, allOk } = formatDoctor(await runDoctor(buildAdapters(cfg, false)));
  console.log(text);
  process.exit(allOk ? 0 : 1);
}
main().catch((e) => { console.error((e as Error).message); process.exit(1); });
