import { resolveConfig } from "./config.js";
import { buildAdapters } from "./registry.js";
import { runDoctor, formatDoctor } from "./doctor.js";

async function main() {
  const cmd = process.argv[2];
  if (cmd !== "doctor") { console.error("usage: bridge doctor"); process.exit(2); }
  const cfg = resolveConfig(process.env);
  // Unguarded on purpose: doctor should see the raw failure, not the breaker's summary.
  const { text, allOk } = formatDoctor(await runDoctor(buildAdapters(cfg, false)));
  console.log(text);
  process.exit(allOk ? 0 : 1);
}
main().catch((e) => { console.error((e as Error).message); process.exit(1); });
