import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseEnv } from "node:util";

/** Repo root = nearest ancestor holding pnpm-workspace.yaml. pnpm --filter runs with cwd = the package, so relative paths would otherwise break. */
export function findRoot(start: string, exists: (p: string) => boolean = existsSync): string {
  let d = resolve(start);
  for (;;) {
    if (exists(join(d, "pnpm-workspace.yaml"))) return d;
    const up = dirname(d);
    if (up === d) return resolve(start);
    d = up;
  }
}

/** Load <root>/.env into env without overriding variables that are already set. */
export function loadDotEnv(root: string, env: NodeJS.ProcessEnv, exists: (p: string) => boolean = existsSync): void {
  const f = join(root, ".env");
  if (!exists(f)) return;
  for (const [k, v] of Object.entries(parseEnv(readFileSync(f, "utf8")))) if (env[k] === undefined) env[k] = v;
}
