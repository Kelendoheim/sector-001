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
