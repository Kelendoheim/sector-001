import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Readout } from "../src/components/Readout.js";
import { Bar } from "../src/components/Bar.js";
import { Sparkline } from "../src/components/Sparkline.js";
import { Pill } from "../src/components/Pill.js";
import { AlertBanner } from "../src/components/AlertBanner.js";
import { AlertLog } from "../src/components/AlertLog.js";
import type { AlertEvent } from "@sector-001/core";

const alert = (over: Partial<AlertEvent> = {}): AlertEvent => ({
  id: "a1", ruleId: "mem-high", severity: "critical", state: "firing",
  message: "Warning: hull breach on node2 \u2014 memory at 97%", plain: "sim node2.memory.used_pct is 97%, above 90%",
  source: "sim", metric: "node2.memory.used_pct", value: 97, at: Date.UTC(2026, 10, 9, 20, 0, 0), ...over,
});

describe("Readout", () => {
  it("shows label, value and unit, and exposes them as one accessible text", () => {
    render(<Readout label="Node 2 memory" value={97.3} unit="%" />);
    expect(screen.getByText("Node 2 memory")).toBeInTheDocument();
    expect(screen.getByText("97.3")).toBeInTheDocument();
    expect(screen.getByTestId("readout")).toHaveAccessibleName("Node 2 memory: 97.3 %");
  });
  it("renders a placeholder when the value is missing", () => {
    render(<Readout label="Disk" value={undefined} unit="%" />);
    expect(screen.getByText("--")).toBeInTheDocument();
  });
});

describe("Bar", () => {
  it("is a progressbar with clamped value and a tone from thresholds", () => {
    render(<Bar label="Memory" value={140} warnAt={70} critAt={90} />);
    const bar = screen.getByRole("progressbar", { name: "Memory" });
    expect(bar).toHaveAttribute("aria-valuenow", "100");
    expect(bar).toHaveAttribute("data-tone", "crit");
  });
  it("uses ok / warn tones below the thresholds", () => {
    const { rerender } = render(<Bar label="CPU" value={20} warnAt={70} critAt={90} />);
    expect(screen.getByRole("progressbar")).toHaveAttribute("data-tone", "ok");
    rerender(<Bar label="CPU" value={75} warnAt={70} critAt={90} />);
    expect(screen.getByRole("progressbar")).toHaveAttribute("data-tone", "warn");
  });
});

describe("Sparkline", () => {
  it("draws a path for 2+ points and gives a text alternative with the latest value", () => {
    render(<Sparkline label="CPU history" points={[10, 20, 15, 30]} />);
    const img = screen.getByRole("img", { name: /CPU history.*latest 30/ });
    expect(img.querySelector("path")).not.toBeNull();
  });
  it("renders no path for fewer than 2 points", () => {
    render(<Sparkline label="x" points={[5]} />);
    expect(screen.getByRole("img").querySelector("path")).toBeNull();
  });
});

describe("Pill", () => {
  it("is a button only when it has an onClick", async () => {
    const fn = vi.fn();
    const { rerender } = render(<Pill>Status</Pill>);
    expect(screen.queryByRole("button")).toBeNull();
    rerender(<Pill onClick={fn}>Status</Pill>);
    await userEvent.click(screen.getByRole("button", { name: "Status" }));
    expect(fn).toHaveBeenCalledOnce();
  });
});

describe("AlertBanner", () => {
  it("announces critical alerts assertively with themed and plain text", () => {
    render(<AlertBanner alerts={[alert()]} />);
    const region = screen.getByRole("alert");
    expect(region).toHaveTextContent("hull breach");
    expect(region).toHaveTextContent("sim node2.memory.used_pct is 97%, above 90%");
  });
  it("shows an all-clear status (polite) when nothing is firing", () => {
    render(<AlertBanner alerts={[]} />);
    expect(screen.getByRole("status")).toHaveTextContent(/all systems nominal/i);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("AlertLog", () => {
  it("lists events newest first with state and a machine-readable time", () => {
    render(<AlertLog alerts={[alert({ id: "b", state: "resolved", message: "Resolved: x" }), alert({ id: "a" })]} />);
    const items = screen.getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent("Resolved");
    expect(items[0]!.querySelector("time")).toHaveAttribute("datetime", "2026-11-09T20:00:00.000Z");
  });
  it("has an empty state", () => {
    render(<AlertLog alerts={[]} />);
    expect(screen.getByText(/no events/i)).toBeInTheDocument();
  });
});
