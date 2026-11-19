import { defineConfig, devices } from "@playwright/test";

// Demo mode: e2e/fast-demo.yaml (simulated fleet, 500 ms ticks, lowered memory threshold, throwaway history DB).
// The UI is the production build served by `vite preview`, which proxies /ws to the daemon on 8001.
// E2E_BASE_URL=http://127.0.0.1:8009 runs against an already-running instance (e.g. the container demo) and starts no servers.
const external = process.env.E2E_BASE_URL;
export default defineConfig({
  testDir: "./e2e",
  timeout: 60_000,
  fullyParallel: false,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: { baseURL: external ?? "http://127.0.0.1:4173", trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: external ? undefined : [
    {
      command: "pnpm --filter @sector-001/daemon start",
      url: "http://127.0.0.1:8001/healthz",
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
      env: { SECTOR_CONFIG: "packages/ui/e2e/fast-demo.yaml", NODE_ENV: "test" },
    },
    {
      command: "pnpm exec vite build && pnpm exec vite preview --host 127.0.0.1 --port 4173 --strictPort",
      url: "http://127.0.0.1:4173/",
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
  ],
});
