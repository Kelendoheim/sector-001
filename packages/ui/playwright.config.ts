import { defineConfig, devices } from "@playwright/test";

// Demo mode: no config/config.yaml and no SECTOR_CONFIG, so the daemon serves the simulated fleet.
// The UI is the production build served by `vite preview`, which proxies /ws to the daemon on 8001.
export default defineConfig({
  testDir: "./e2e",
  timeout: 60_000,
  fullyParallel: false,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: { baseURL: "http://127.0.0.1:4173", trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: [
    {
      command: "pnpm --filter @sector-001/daemon start",
      url: "http://127.0.0.1:8001/healthz",
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
      env: { SECTOR_CONFIG: "", NODE_ENV: "test" },
    },
    {
      command: "pnpm exec vite build && pnpm exec vite preview --host 127.0.0.1 --port 4173 --strictPort",
      url: "http://127.0.0.1:4173/",
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
  ],
});
