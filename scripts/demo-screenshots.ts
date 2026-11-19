/**
 * Captures docs/media/*.png and a short WebM (+ GIF when ffmpeg exists) from DEMO MODE ONLY.
 * Starts its own daemon on 127.0.0.1:8009 with simulated data, a fast config and the built UI; never reads real config.
 * Run:  pnpm run demo-media
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "docs", "media");
const PORT = 8009;
const base = `http://127.0.0.1:${PORT}`;
const { chromium } = createRequire(join(root, "packages/ui/package.json"))("@playwright/test") as typeof import("@playwright/test");

const tmp = mkdtempSync(join(tmpdir(), "s001-media-"));
const cfg = join(tmp, "demo.yaml");
// Demo only: sim adapter, no token, loopback, throwaway history/audit under tmp. Lowered memory threshold so an alert shows within seconds.
writeFileSync(cfg, `mode: demo
server: { host: 127.0.0.1, port: ${PORT}, staticDir: packages/ui/dist }
history: { enabled: true, path: ${join(tmp, "h.sqlite")}, retentionDays: 1, minIntervalMs: 0 }
audit: { path: ${join(tmp, "audit.log")} }
adapters:
  - { id: sim, kind: sim, intervalMs: 500 }
rules:
  - id: mem-high
    metric: "*.memory.used_pct"
    when: { op: ">", value: 62 }
    clearWhen: { op: "<", value: 56 }
    forMs: 0
    severity: critical
    message: "Warning: hull breach on {metric} \\u2014 memory at {value}{unit}"
    plain: "{source} {metric} is {value}{unit}, above 62%"
`);

const sh = (cmd: string, args: string[]) => { const r = spawnSync(cmd, args, { cwd: root, stdio: "inherit" }); if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed`); };

async function waitHealthy(): Promise<void> {
  for (let i = 0; i < 60; i++) { try { if ((await fetch(`${base}/healthz`)).ok) return; } catch { /* not up yet */ } await new Promise((r) => setTimeout(r, 500)); }
  throw new Error("daemon did not become healthy");
}

async function main() {
  mkdirSync(out, { recursive: true });
  if (!existsSync(join(root, "packages/ui/dist/index.html"))) sh("pnpm", ["--filter", "@sector-001/ui", "exec", "vite", "build"]);
  let daemon: ChildProcess | undefined;
  try {
    daemon = spawn("pnpm", ["--filter", "@sector-001/daemon", "start"], { cwd: root, env: { ...process.env, SECTOR_CONFIG: cfg, NODE_ENV: "test" }, stdio: "ignore" });
    await waitHealthy();
    const browser = await chromium.launch();
    const settle = async (page: import("@playwright/test").Page) => {
      await page.goto(base);
      await page.getByText("Link established").waitFor({ timeout: 15_000 });
      await page.getByText("Waiting for telemetry.").waitFor({ state: "detached", timeout: 15_000 });
      await page.getByRole("alert").first().waitFor({ timeout: 60_000 }).catch(() => undefined); // alerting state if it appears
      await page.waitForTimeout(1500);
    };
    const shot = async (name: string, viewport: { width: number; height: number }, fullPage: boolean) => {
      const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 });
      const page = await ctx.newPage();
      await settle(page);
      await page.screenshot({ path: join(out, name), fullPage });
      await ctx.close();
    };
    await shot("desktop.png", { width: 1280, height: 800 }, true);
    await shot("mobile.png", { width: 390, height: 844 }, true);

    const vdir = join(tmp, "video");
    const ctx = await browser.newContext({ viewport: { width: 960, height: 600 }, recordVideo: { dir: vdir, size: { width: 960, height: 600 } } });
    const page = await ctx.newPage();
    await settle(page);
    await page.waitForTimeout(6000);
    await ctx.close();
    const webm = readdirSync(vdir).find((f) => f.endsWith(".webm"));
    if (!webm) throw new Error("no video recorded");
    renameSync(join(vdir, webm), join(out, "demo.webm"));
    await browser.close();

    const ff = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" });
    if (ff.status === 0) {
      const r = spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-i", join(out, "demo.webm"), "-vf", "fps=5,scale=560:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=24[p];[b][p]paletteuse=dither=none", join(out, "demo.gif")]);
      console.log(r.status === 0 ? "gif written" : `gif failed: ${r.stderr}`);
    } else console.log("ffmpeg not found; WebM only");
    for (const f of readdirSync(out)) console.log(f, Math.round(statSync(join(out, f)).size / 1024), "KB");
  } finally {
    daemon?.kill("SIGTERM");
    rmSync(tmp, { recursive: true, force: true });
  }
}
main().catch((e) => { console.error((e as Error).message); process.exit(1); });
