import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];

test.describe("command params form and confirm modal (demo mode, sim adapter)", () => {
  test("keyboard-only: open form, change range with arrows, propose, confirm modal traps focus, Esc cancels; axe clean", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByText("Link established")).toBeVisible({ timeout: 15_000 });
    const open = page.getByRole("button", { name: /propose sim set-load/i });
    await expect(open).toBeVisible({ timeout: 15_000 });

    // Form opens from the keyboard.
    await open.focus(); await page.keyboard.press("Enter");
    const group = page.getByRole("group", { name: /sim set-load/i });
    await expect(group).toBeVisible();
    const node = group.getByLabel(/^node/i);
    await expect(node).toBeFocused();
    await expect(node).toHaveAttribute("type", "range");
    await page.keyboard.press("ArrowRight"); await page.keyboard.press("ArrowRight");
    await expect(node).toHaveValue("3");
    await page.keyboard.press("Tab");
    const pct = group.getByLabel(/^pct/i); await expect(pct).toBeFocused();
    await page.keyboard.press("End"); await expect(pct).toHaveValue("100");
    await expect(pct).toHaveAccessibleDescription(/0 to 100/);

    const formAxe = await new AxeBuilder({ page }).withTags(TAGS).analyze();
    expect(formAxe.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);

    // Raw JSON fallback is collapsed until asked for.
    await expect(page.getByLabel(/raw json/i)).toBeHidden();

    // Propose from the keyboard (Enter in a field submits) and land in the confirm modal.
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(/set-load/);
    await expect(dialog).toContainText(/"node":3/); await expect(dialog).toContainText(/"pct":100/);
    await expect(page.getByRole("button", { name: "Cancel" })).toBeFocused();

    const modalAxe = await new AxeBuilder({ page }).include("[role=dialog]").withTags(TAGS).analyze();
    expect(modalAxe.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.length}`)).toEqual([]);
    const contrast = await new AxeBuilder({ page }).include("[role=dialog]").withRules(["color-contrast"]).analyze();
    expect(contrast.violations.map((v) => v.id)).toEqual([]);

    // Tab is trapped inside the dialog.
    for (let i = 0; i < 5; i++) { await page.keyboard.press("Tab"); expect(await page.evaluate(() => !!document.activeElement?.closest("[role=dialog]"))).toBe(true); }

    // Esc cancels (sends a reject) and focus returns to the page.
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  });

  test("keyboard confirm executes the command against the sim and the audit list shows a verifiable entry", async ({ page }) => {
    await page.goto("/");
    const open = page.getByRole("button", { name: /propose sim ping/i });
    await expect(open).toBeVisible({ timeout: 15_000 });
    await open.focus(); await page.keyboard.press("Enter"); // ping has no params: straight to the modal
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Tab"); await expect(page.getByRole("button", { name: /^confirm/i })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("status").filter({ hasText: /executed/i })).toBeVisible();
    await page.getByRole("button", { name: /refresh/i }).click();
    await expect(page.getByRole("list", { name: /command audit log/i })).toContainText(/execute/);
  });

  test("invalid server-side input is refused with an alert and the form stays open (raw JSON path)", async ({ page }) => {
    await page.goto("/");
    const open = page.getByRole("button", { name: /propose sim set-load/i });
    await expect(open).toBeVisible({ timeout: 15_000 });
    await open.focus(); await page.keyboard.press("Enter");
    await page.getByText(/advanced: raw json/i).click();
    await page.getByLabel(/raw json/i).fill('{"node": 99, "pct": 5}');
    await page.getByRole("button", { name: /^propose$/i }).click();
    await expect(page.getByRole("alert").filter({ hasText: /invalid_params/ })).toBeVisible();
    await expect(page.getByRole("group", { name: /sim set-load/i })).toBeVisible();
  });
});
