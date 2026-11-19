import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import axe from "axe-core";
import type { Reading } from "@sector-001/core";
import { initialState, reduce } from "../src/lib/store.js";
import { selectPihole, selectProxmox, humanUptime } from "../src/lib/infra.js";
import { PiholePanel } from "../src/components/PiholePanel.js";
import { ProxmoxPanel } from "../src/components/ProxmoxPanel.js";

const rd = (metric: string, value: number | string | boolean, source = "pve"): Reading => ({ source, metric, value, at: 1 });
const feed = (rs: Reading[]) => rs.reduce((s, r) => reduce(s, { type: "reading", reading: r }), initialState);

describe("selectPihole", () => {
  it("is undefined without pihole readings", () => { expect(selectPihole(feed([rd("proxmox.nodes.online", 1)]))).toBeUndefined(); });
  it("collects headline numbers per source", () => {
    const v = selectPihole(feed([rd("pihole.queries_today", 100, "ph"), rd("pihole.blocked_pct", 20, "ph"), rd("pihole.blocking", true, "ph"), rd("pihole.gravity_domains", 5000, "ph"), rd("pihole.clients.active", 4, "ph"), rd("pihole.clients.total", 9, "ph")]));
    expect(v).toEqual([{ id: "ph", queries: 100, blockedPct: 20, blocking: true, gravity: 5000, clientsActive: 4, clientsTotal: 9 }]);
  });
});

describe("selectProxmox", () => {
  const rs = [
    rd("proxmox.node.pve1.state", "up"), rd("proxmox.node.pve1.cpu.used_pct", 12.3), rd("proxmox.node.pve1.memory.used_pct", 25), rd("proxmox.node.pve1.uptime_s", 90000),
    rd("proxmox.node.pve2.state", "down"),
    rd("proxmox.guests.running", 2), rd("proxmox.guests.stopped", 1),
    rd("proxmox.guest.web.state", "running"), rd("proxmox.guest.old.state", "stopped"), rd("proxmox.guest.dead.state", "gone"),
    rd("proxmox.storage.tank.used_pct", 95), rd("proxmox.storage.local.used_pct", 50),
  ];
  it("groups nodes, guests (without gone) and storage, sorted", () => {
    const v = selectProxmox(feed(rs))!;
    expect(v.nodes.map((n) => n.name)).toEqual(["pve1", "pve2"]);
    expect(v.nodes[0]).toMatchObject({ state: "up", cpu: 12.3, memory: 25, uptimeS: 90000 });
    expect(v.guests.map((g) => g.name)).toEqual(["old", "web"]);
    expect(v.running).toBe(2); expect(v.stopped).toBe(1);
    expect(v.storage).toEqual([{ name: "local", used: 50 }, { name: "tank", used: 95 }]);
  });
  it("humanUptime", () => { expect(humanUptime(90000)).toBe("1d 1h"); expect(humanUptime(3700)).toBe("1h 1m"); expect(humanUptime(120)).toBe("2m"); });
});

describe("panels", () => {
  it("ProxmoxPanel renders nodes, guests, storage and passes axe", async () => {
    const s = feed([rd("proxmox.node.pve1.state", "up"), rd("proxmox.node.pve1.cpu.used_pct", 10), rd("proxmox.node.pve1.memory.used_pct", 20), rd("proxmox.node.pve2.state", "down"), rd("proxmox.guest.web.state", "running"), rd("proxmox.guest.old.state", "stopped"), rd("proxmox.storage.tank.used_pct", 95), rd("proxmox.guests.running", 1), rd("proxmox.guests.stopped", 1)]);
    const { container } = render(<ProxmoxPanel view={selectProxmox(s)!} />);
    expect(screen.getByRole("heading", { name: "Proxmox" })).toBeInTheDocument();
    expect(screen.getByText("pve2").closest("article")).toHaveAttribute("data-down");
    expect(screen.getByRole("group", { name: /Storage tank: 95/ })).toBeInTheDocument();
    expect(screen.getAllByRole("progressbar").length).toBeGreaterThan(0);
    const r = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
    expect(r.violations).toEqual([]);
  });
  it("PiholePanel flags blocking disabled and passes axe", async () => {
    const s = feed([rd("pihole.queries_today", 100, "ph"), rd("pihole.blocked_pct", 20, "ph"), rd("pihole.blocking", false, "ph"), rd("pihole.gravity_domains", 5000, "ph")]);
    const { container } = render(<PiholePanel views={selectPihole(s)!} />);
    expect(screen.getByText(/blocking/i, { selector: ".readout__label" })).toBeInTheDocument();
    expect(screen.getByRole("group", { name: /Blocking: disabled/ })).toBeInTheDocument();
    expect(container.querySelector("article")).toHaveAttribute("data-down");
    const r = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
    expect(r.violations).toEqual([]);
  });
});
