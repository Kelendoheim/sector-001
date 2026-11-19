import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import axe from "axe-core";
import type { Reading } from "@sector-001/core";
import { initialState, reduce } from "../src/lib/store.js";
import { selectNanoleaf } from "../src/lib/nanoleaf.js";
import { NanoleafPanel } from "../src/components/NanoleafPanel.js";
import { Dashboard } from "../src/App.js";

const rd = (metric: string, value: number | string | boolean): Reading => ({ source: "nl", metric, value, at: 1 });
const feed = (rs: Reading[]) => rs.reduce((s, r) => reduce(s, { type: "reading", reading: r }), initialState);
const rs = [rd("nanoleaf.online", true), rd("nanoleaf.on", true), rd("nanoleaf.brightness", 60), rd("nanoleaf.ct", 4000), rd("nanoleaf.effect", "Northern Lights"), rd("nanoleaf.panels", 9)];

describe("selectNanoleaf", () => {
  it("is undefined without readings and maps the metrics", () => {
    expect(selectNanoleaf(feed([rd("other.x", 1)]))).toBeUndefined();
    expect(selectNanoleaf(feed(rs))).toEqual({ online: true, on: true, brightness: 60, ct: 4000, effect: "Northern Lights", panels: 9 });
  });
});
describe("NanoleafPanel", () => {
  it("renders nothing without data, shows state with data, flags offline", () => {
    const { container, rerender } = render(<NanoleafPanel state={initialState} />);
    expect(container.textContent).toBe("");
    rerender(<NanoleafPanel state={feed(rs)} />);
    expect(screen.getByRole("heading", { name: "Ambient panels" })).toBeTruthy();
    expect(screen.getByText("Northern Lights")).toBeTruthy();
    rerender(<NanoleafPanel state={feed([rd("nanoleaf.online", false)])} />);
    expect(screen.getByText("offline")).toBeTruthy();
  });
  it("is mounted in the Dashboard and passes axe", async () => {
    const { container } = render(<Dashboard state={feed(rs)} />);
    expect(screen.getByRole("heading", { name: "Ambient panels" })).toBeTruthy();
    const r = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
    expect(r.violations.map((v) => v.id)).toEqual([]);
  });
});
