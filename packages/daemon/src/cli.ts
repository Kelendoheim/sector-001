import { resolveConfig } from "./config.js";
import { findRoot, loadDotEnv } from "./paths.js";
import { fetchCertPem } from "./cert.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { buildAdapters } from "./registry.js";
import { runDoctor, formatDoctor } from "./doctor.js";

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

async function main() {
  const cmd = process.argv[2];
  if (cmd === "pin-cert") return pinCert(process.argv[3], Number(process.argv[4] ?? 443));
  if (cmd !== "doctor") { console.error("usage: bridge doctor | bridge pin-cert <host> [port]"); process.exit(2); }
  loadDotEnv(findRoot(process.cwd()), process.env);
  const cfg = resolveConfig(process.env);
  // Unguarded on purpose: doctor should see the raw failure, not the breaker's summary.
  const { text, allOk } = formatDoctor(await runDoctor(buildAdapters(cfg, false)));
  console.log(text);
  process.exit(allOk ? 0 : 1);
}
main().catch((e) => { console.error((e as Error).message); process.exit(1); });
