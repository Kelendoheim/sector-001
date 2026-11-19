import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

test.describe("demo mode smoke", () => {
  test("page loads and readings stream in", async ({ page }) => {
    await page.goto("/");
    await expect(page).toHaveTitle(/.+/);
    await expect(page.getByRole("heading", { level: 1, name: "Sector 001" })).toBeVisible();
    await expect(page.getByText("Link established")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("demo mode")).toBeVisible();
    // Readings appear: the "Waiting for telemetry" placeholder goes away.
    await expect(page.getByText("Waiting for telemetry.")).toHaveCount(0, { timeout: 15_000 });
    await expect(page.getByRole("heading", { level: 2, name: "Nodes" })).toBeVisible();
  });

  test("keyboard focus order follows the DOM and is visible", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByText("Link established")).toBeVisible({ timeout: 15_000 });
    const focusables = await page.evaluate(() =>
      Array.from(document.querySelectorAll<HTMLElement>("a[href],button,input,select,textarea,[tabindex]"))
        .filter((e) => e.tabIndex >= 0 && !e.hasAttribute("disabled"))
        .length);
    // The dashboard is read-only today, so it may have no tab stops at all. That is fine;
    // what must hold is that nothing uses a positive tabindex and any tab stops are ordered.
    const positive = await page.evaluate(() => document.querySelectorAll("[tabindex]:not([tabindex='0']):not([tabindex^='-'])").length);
    expect(positive, "positive tabindex breaks natural focus order").toBe(0);
    if (focusables === 0) {
      await page.keyboard.press("Tab");
      await expect(page.locator("body")).toBeVisible();
      return;
    }
    let lastIndex = -1;
    for (let i = 0; i < Math.min(focusables, 12); i++) {
      await page.keyboard.press("Tab");
      const info = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        if (!el || el === document.body) return null;
        const all = Array.from(document.querySelectorAll("*"));
        const r = el.getBoundingClientRect();
        return { index: all.indexOf(el), visible: r.width > 0 && r.height > 0 };
      });
      expect(info, `Tab #${i + 1} should land on an element`).not.toBeNull();
      expect(info!.visible).toBe(true);
      expect(info!.index, "focus must move forward in DOM order (no positive tabindex)").toBeGreaterThan(lastIndex);
      lastIndex = info!.index;
    }
  });

  test("axe finds no serious or critical violations", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByText("Link established")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("Waiting for telemetry.")).toHaveCount(0, { timeout: 15_000 });
    const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    const bad = results.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
    expect(bad.map((v) => `${v.id}: ${v.nodes.length} node(s)`)).toEqual([]);
  });
});

test.describe("alerting state and history prefill (demo mode, fast config)", () => {
  test("axe color-contrast passes while an alert is firing; reload prefills sparklines from history", async ({ page }) => {
    test.setTimeout(90_000);
    await page.goto("/");
    await expect(page.getByText("Link established")).toBeVisible({ timeout: 15_000 });
    // Alerting state: the header status flips and the banner lists an active alert.
    await expect(page.locator(".frame")).toHaveAttribute("data-status", "alert", { timeout: 45_000 });
    await expect(page.getByText(/hull breach/).first()).toBeVisible();

    const results = await new AxeBuilder({ page }).withRules(["color-contrast"]).analyze();
    expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
    expect(results.passes.some((p) => p.id === "color-contrast"), "color-contrast actually evaluated nodes").toBe(true);
    const all = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(all.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => v.id)).toEqual([]);

    // Reload: a fresh page has one live point per series from the snapshot, so a long sparkline right
    // after load can only come from /api/history/batch (one request, not one per series).
    const history: string[] = [];
    page.on("request", (r) => { if (r.url().includes("/api/history")) history.push(new URL(r.url()).pathname); });
    await page.reload();
    await expect(page.getByText("Link established")).toBeVisible({ timeout: 15_000 });
    const pointCount = () => page.evaluate(() => {
      const d = document.querySelector("svg.spark path")?.getAttribute("d") ?? "";
      return (d.match(/[ML]/g) ?? []).length;
    });
    await expect.poll(pointCount, { timeout: 5_000 }).toBeGreaterThanOrEqual(10);
    expect(history, "one batched request, no per-series requests").toEqual(["/api/history/batch"]);
  });
});
