import { resolveConfig } from "./config.js";
import { findRoot, loadDotEnv } from "./paths.js";
import { fetchCertPem } from "./cert.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { buildAdapters } from "./registry.js";
import { runDoctor, formatDoctor } from "./doctor.js";
import { pairSamsungTv } from "./adapters/samsung-tv.js";
import { verifyAuditChain } from "./commands/audit.js";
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

/** Verify the audit hash chain (rotated files included). Path defaults to the configured audit.path; AUDIT_HMAC_KEY selects HMAC mode. */
function auditVerify(arg: string | undefined) {
  const root = findRoot(process.cwd());
  loadDotEnv(root, process.env);
  const path = arg ? resolve(process.env.INIT_CWD ?? process.cwd(), arg) : resolve(root, resolveConfig(process.env).audit.path);
  const key = process.env.AUDIT_HMAC_KEY || undefined;
  const r = verifyAuditChain(path, { hmacKey: key });
  if (r.ok && r.files === 0) { console.log(`no audit log at ${path}; nothing to verify`); process.exit(arg ? 2 : 0); }
  if (r.ok) {
    console.log(`audit chain OK: ${r.records} chained record(s) in ${r.files} file(s), mode ${r.mode}${r.legacy ? `, ${r.legacy} legacy unchained record(s)` : ""}${r.partial ? ", oldest retained file does not start at genesis (older files were rotated away)" : ""}`);
    console.log("Note: this detects edits, deletions, reordering and middle truncation. It cannot detect removal of the newest records or a full rewrite by someone who can write the file" + (key ? " and does not hold the HMAC key." : " (set AUDIT_HMAC_KEY to raise that bar)."));
    process.exit(0);
  }
  const b = r.brokenAt!;
  console.log(`audit chain BROKEN at ${b.file} line ${b.line} (${b.reason}). Records before that point verified: ${r.records}.${r.mode === "sha256" ? " If this log was written with AUDIT_HMAC_KEY, set the same key and retry." : ""}`);
  process.exit(1);
}

async function main() {
  const cmd = process.argv[2];
  if (cmd === "pin-cert") return pinCert(process.argv[3], Number(process.argv[4] ?? 443));
  if (cmd === "tv-pair") return tvPair(process.argv[3], process.argv.slice(4));
  if (cmd === "audit-verify") return auditVerify(process.argv[3]);
  if (cmd === "record") return record(process.argv.slice(3));
  if (cmd !== "doctor") { console.error("usage: bridge doctor | bridge audit-verify [path] | bridge record <adapterId> [--out dir] | bridge pin-cert <host> [port] | bridge tv-pair <host> [--insecure]"); process.exit(2); }
  loadDotEnv(findRoot(process.cwd()), process.env);
  const cfg = resolveConfig(process.env);
  // Unguarded on purpose: doctor should see the raw failure, not the breaker's summary.
  const { text, allOk } = formatDoctor(await runDoctor(buildAdapters(cfg, false)));
  console.log(text);
  process.exit(allOk ? 0 : 1);
}
main().catch((e) => { console.error((e as Error).message); process.exit(1); });
