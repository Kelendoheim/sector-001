import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import axe from "axe-core";
import type { AlertEvent, Reading } from "@sector-001/core";
import { Dashboard } from "../src/App.js";
import { initialState, reduce, type State } from "../src/lib/store.js";

const rd = (metric: string, value: number | string): Reading => ({ source: "sim", metric, value, at: 1 });
const alert: AlertEvent = { id: "a1", ruleId: "mem-high", severity: "critical", state: "firing", message: "Warning: hull breach on node2.memory.used_pct \u2014 memory at 97%", plain: "sim node2.memory.used_pct is 97%, above 90%", source: "sim", metric: "node2.memory.used_pct", value: 97, at: 1 };

function populated(withAlert: boolean): State {
  let s = reduce(initialState, { type: "hello", version: "0", mode: "demo" });
  s = reduce(s, { type: "connection", connected: true });
  const readings = ["node1", "node2"].flatMap((n) => [rd(`${n}.cpu.used_pct`, 20), rd(`${n}.memory.used_pct`, n === "node2" && withAlert ? 97 : 50), rd(`${n}.disk.used_pct`, 60), rd(`${n}.container.state`, "up")]);
  s = reduce(s, { type: "snapshot", readings, alerts: withAlert ? [alert] : [] });
  return s;
}

async function violations(container: HTMLElement) {
  // color-contrast needs real layout; jsdom cannot compute it, so it is checked in the browser pass instead.
  const r = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
  return r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
}

describe("Dashboard", () => {
  it("renders nodes and an all-clear banner when nothing is firing", () => {
    render(<Dashboard state={populated(false)} />);
    expect(screen.getByRole("heading", { level: 1, name: "Sector 001" })).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(/all systems nominal/i);
    expect(screen.getAllByRole("progressbar").length).toBe(6);
  });
  it("shows the alert banner with themed and plain text when something is firing", () => {
    render(<Dashboard state={populated(true)} />);
    expect(screen.getByRole("alert")).toHaveTextContent("hull breach");
    expect(screen.getByRole("alert")).toHaveTextContent("above 90%");
  });
  it("shows link lost when disconnected", () => {
    render(<Dashboard state={initialState} />);
    expect(screen.getByText("Link lost")).toBeInTheDocument();
    expect(screen.getByText(/waiting for telemetry/i)).toBeInTheDocument();
  });
  it("has no axe violations (nominal, alerting, and disconnected)", async () => {
    for (const st of [populated(false), populated(true), initialState]) {
      const { container, unmount } = render(<Dashboard state={st} />);
      expect(await violations(container)).toEqual([]);
      unmount();
    }
  });
});

describe("Dashboard with real-host data", () => {
  it("shows containers and integrations, with states announced as text", () => {
    let s = reduce(initialState, { type: "connection", connected: true });
    for (const r of [rd("homeserver.cpu.used_pct", 10), rd("homeserver.memory.used_pct", 40), rd("homeserver.disk.used_pct", 50), { source: "docker", metric: "docker.container.web.state", value: "up", at: 1 } as Reading, { source: "docker", metric: "adapter.up", value: false, at: 1 } as Reading])
      s = reduce(s, { type: "reading", reading: r });
    render(<Dashboard state={s} />);
    expect(screen.getByRole("heading", { name: "Containers" })).toBeInTheDocument();
    expect(screen.getByText("web")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Integrations" })).toBeInTheDocument();
    expect(screen.getByText("offline")).toBeInTheDocument();
    expect(screen.getByText("Homeserver")).toBeInTheDocument();
  });
  it("hides the Network section when no network metrics exist", () => {
    let s = reduce(initialState, { type: "reading", reading: rd("homeserver.cpu.used_pct", 10) });
    s = reduce(s, { type: "connection", connected: true });
    render(<Dashboard state={s} />);
    expect(screen.queryByRole("heading", { name: "Network" })).toBeNull();
  });
  it("does not show a Container line for hosts that report none", () => {
    let s = reduce(initialState, { type: "reading", reading: rd("homeserver.cpu.used_pct", 10) });
    s = reduce(s, { type: "connection", connected: true });
    render(<Dashboard state={s} />);
    expect(screen.queryByText("Container")).toBeNull();
  });
  it("shows a Network gear section with devices and client counts when UniFi data exists", () => {
    let s = reduce(initialState, { type: "connection", connected: true });
    for (const r of [rd("unifi.devices.total", 2), rd("unifi.device.Gateway-Main.state", "up"), rd("unifi.device.Garage-AP.state", "down"), rd("unifi.clients.total", 6), rd("unifi.clients.wired", 3), rd("unifi.clients.wireless", 3)])
      s = reduce(s, { type: "reading", reading: { ...r, source: "unifi" } });
    render(<Dashboard state={s} />);
    expect(screen.getByRole("heading", { name: "Network gear" })).toBeInTheDocument();
    expect(screen.getByText("Gateway-Main")).toBeInTheDocument();
    expect(screen.getByText("Garage-AP")).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Clients: 6" })).toBeInTheDocument();
  });
  it("shows a Litter box panel with waste, litter and last clean when Litter-Robot data exists", () => {
    let s = reduce(initialState, { type: "connection", connected: true });
    for (const r of [{ ...rd("litterrobot.online", 1), value: true }, rd("litterrobot.status", "ready"), rd("litterrobot.waste_pct", 42), rd("litterrobot.litter_pct", 60), rd("litterrobot.cycles_since_empty", 17), rd("litterrobot.last_clean_age_s", 5400)])
      s = reduce(s, { type: "reading", reading: { ...r, source: "cat" } });
    render(<Dashboard state={s} />);
    expect(screen.getByRole("heading", { name: "Litter box" })).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Waste drawer: 42 %" })).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Litter: 60 %" })).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Status: ready" })).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Last clean: 1h 30m ago" })).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "cat waste drawer" })).toBeInTheDocument();
  });
  it("marks an offline litter box and hides the section when there is no data", () => {
    let s = reduce(initialState, { type: "connection", connected: true });
    const first = render(<Dashboard state={s} />);
    expect(screen.queryByRole("heading", { name: "Litter box" })).toBeNull();
    first.unmount();
    s = reduce(s, { type: "reading", reading: { ...rd("litterrobot.online", 0), value: false, source: "cat" } });
    s = reduce(s, { type: "reading", reading: { ...rd("litterrobot.status", "offline"), source: "cat" } });
    render(<Dashboard state={s} />);
    expect(screen.getByRole("group", { name: "Status: offline" })).toBeInTheDocument();
    expect(document.querySelector("article[data-down]")).not.toBeNull();
  });
});
