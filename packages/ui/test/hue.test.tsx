import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import axe from "axe-core";
import type { Reading } from "@sector-001/core";
import { initialState, reduce } from "../src/lib/store.js";
import { selectHue } from "../src/lib/hue.js";
import { HuePanel } from "../src/components/HuePanel.js";
import { Dashboard } from "../src/App.js";

const rd = (metric: string, value: number | string | boolean): Reading => ({ source: "hue", metric, value, at: 1 });
const feed = (rs: Reading[]) => rs.reduce((s, r) => reduce(s, { type: "reading", reading: r }), initialState);
const rs = [
  rd("hue.lights.total", 4), rd("hue.lights.on", 2), rd("hue.lights.unreachable", 1),
  rd("hue.room.Living-Room.lights_total", 3), rd("hue.room.Living-Room.lights_on", 2), rd("hue.room.Living-Room.lights_unreachable", 0), rd("hue.room.Living-Room.brightness_avg", 60),
  rd("hue.room.Porch.lights_total", 1), rd("hue.room.Porch.lights_on", 0), rd("hue.room.Porch.lights_unreachable", 1), rd("hue.room.Porch.brightness_avg", 0),
  rd("hue.light.Porch.reachable", false), rd("hue.light.Desk.reachable", true),
  rd("hue.sensor.Hall.temperature_c", 21.5), rd("hue.sensor.Hall.motion", true),
  rd("hue.device.Dimmer.battery_pct", 12), rd("hue.device.Hall.battery_pct", 88), rd("hue.zone.Down.lights_on", 1),
];

describe("selectHue", () => {
  it("is undefined without Hue readings", () => { expect(selectHue(feed([rd("other.x", 1)]))).toBeUndefined(); });
  it("groups rooms, sensors, batteries and unreachable lights", () => {
    const v = selectHue(feed(rs))!;
    expect(v.lightsOn).toBe(2); expect(v.lightsTotal).toBe(4); expect(v.unreachable).toBe(1);
    expect(v.rooms.map((r) => r.name)).toEqual(["Living-Room", "Porch"]);
    expect(v.rooms[0]).toMatchObject({ on: 2, total: 3, brightness: 60 });
    expect(v.sensors).toEqual([{ name: "Hall", temperature: 21.5, motion: true }]);
    expect(v.batteries).toEqual([{ name: "Dimmer", pct: 12 }, { name: "Hall", pct: 88 }]);
    expect(v.offlineLights).toEqual(["Porch"]);
    expect(v.rooms.some((r) => r.name === "Down")).toBe(false);
  });
});

describe("HuePanel", () => {
  it("renders nothing without data and shows read-only panel with data", () => {
    const { container, rerender } = render(<HuePanel state={initialState} />);
    expect(container.textContent).toBe("");
    rerender(<HuePanel state={feed(rs)} />);
    expect(screen.getByRole("heading", { name: "Lighting" })).toBeTruthy();
    expect(screen.getByText("Living Room")).toBeTruthy();
    expect(screen.getByText(/cannot switch or dim/i)).toBeTruthy();
  });
  it("is mounted in the Dashboard and passes axe", async () => {
    const { container } = render(<Dashboard state={feed(rs)} />);
    expect(screen.getByRole("heading", { name: "Lighting" })).toBeTruthy();
    const r = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
    expect(r.violations.map((v) => v.id)).toEqual([]);
  });
});
