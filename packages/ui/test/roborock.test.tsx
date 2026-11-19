import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import axe from "axe-core";
import type { Reading } from "@sector-001/core";
import { initialState, reduce } from "../src/lib/store.js";
import { selectRoborock, shortDuration, stateLabel } from "../src/lib/roborock.js";
import { RoborockPanel } from "../src/components/RoborockPanel.js";

const rd = (metric: string, value: number | string | boolean, source = "vac", tags?: Record<string, string>): Reading => ({ source, metric, value, at: 1, ...(tags ? { tags } : {}) });
const feed = (rs: Reading[]) => rs.reduce((s, r) => reduce(s, { type: "reading", reading: r }), initialState);
const good = [rd("roborock.state", "charging"), rd("roborock.battery", 87), rd("roborock.charging", true), rd("roborock.error", 0), rd("roborock.clean_area", 12.3), rd("roborock.clean_duration_s", 3900),
  rd("roborock.consumable.main_brush_pct", 50), rd("roborock.consumable.filter_pct", 8), rd("roborock.needs_login", false)];

describe("selectRoborock", () => {
  it("is undefined without roborock readings", () => { expect(selectRoborock(feed([rd("pihole.blocking", true)]))).toBeUndefined(); });
  it("collects scalars and sorted consumables per source", () => {
    expect(selectRoborock(feed(good))).toEqual([{ id: "vac", needsLogin: false, state: "charging", battery: 87, charging: true, error: 0, areaM2: 12.3, durationS: 3900,
      consumables: [{ name: "filter", label: "Filter", pct: 8 }, { name: "main_brush", label: "Main brush", pct: 50 }] }]);
  });
  it("carries the fixed needs_login message", () => {
    const v = selectRoborock(feed([rd("roborock.needs_login", true, "vac", { message: "Please log in" })]))![0]!;
    expect(v.needsLogin).toBe(true); expect(v.loginMessage).toBe("Please log in");
  });
  it("helpers", () => { expect(shortDuration(3900)).toBe("1h 5m"); expect(shortDuration(90)).toBe("1m"); expect(shortDuration(20)).toBe("20s"); expect(stateLabel("device_offline")).toBe("device offline"); });
});

describe("RoborockPanel", () => {
  it("renders status and consumables with progress bars and passes axe", async () => {
    const { container } = render(<RoborockPanel views={selectRoborock(feed(good))!} />);
    expect(screen.getByRole("heading", { name: "Robot vacuum" })).toBeInTheDocument();
    expect(screen.getByRole("group", { name: /Battery: 87 % \(charging\)/ })).toBeInTheDocument();
    expect(screen.getByRole("group", { name: /Filter: 8 % left/ })).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "Filter remaining" })).toHaveAttribute("aria-valuenow", "8");
    expect(container.querySelector("article")).not.toHaveAttribute("data-down");
    const r = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
    expect(r.violations).toEqual([]);
  });
  it("flags needs_login and an error code, announces them, and passes axe", async () => {
    const s = feed([rd("roborock.needs_login", true, "vac", { message: "Roborock session expired: run roborock-login on the host, then restart the sidecar" }), rd("roborock.error", 5), rd("roborock.state", "error")]);
    const { container } = render(<RoborockPanel views={selectRoborock(s)!} />);
    expect(screen.getByRole("alert")).toHaveTextContent(/run roborock-login/);
    expect(container.querySelector("article")).toHaveAttribute("data-down");
    expect(screen.getByRole("group", { name: /Error code: 5/ })).toBeInTheDocument();
    const r = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
    expect(r.violations).toEqual([]);
  });
  it("renders hostile text as text, not markup", () => {
    const s = feed([rd("roborock.needs_login", true, "vac", { message: "<img src=x onerror=alert(1)>" })]);
    const { container } = render(<RoborockPanel views={selectRoborock(s)!} />);
    expect(container.querySelector("img")).toBeNull();
  });
});
