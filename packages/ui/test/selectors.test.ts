import { describe, expect, it } from "vitest";
import type { Reading } from "@sector-001/core";
import { initialState, reduce, selectNodes, selectContainers, selectAdapters, selectNetwork, selectMedia, selectIrrigation, selectCooks, selectLitterRobot } from "../src/lib/store.js";

const rd = (source: string, metric: string, value: number | string | boolean): Reading => ({ source, metric, value, at: 1 });
const feed = (rs: Reading[]) => rs.reduce((s, r) => reduce(s, { type: "reading", reading: r }), initialState);

describe("selectors for real hosts", () => {
  it("selectNodes accepts any host name, not only nodeN", () => {
    const s = feed([rd("home", "homeserver.cpu.used_pct", 12), rd("home", "homeserver.memory.used_pct", 40), rd("home", "homeserver.disk.used_pct", 66), rd("home", "docker.container.web.state", "up")]);
    const nodes = selectNodes(s);
    expect(nodes.map((n) => n.id)).toEqual(["homeserver"]);
    expect(nodes[0]).toMatchObject({ cpu: 12, memory: 40, disk: 66 });
  });
  it("selectContainers lists docker containers with state, sorted by name", () => {
    const s = feed([rd("d", "docker.container.web.state", "up"), rd("d", "docker.container.db.state", "down"), rd("d", "docker.containers.running", 1)]);
    expect(selectContainers(s)).toEqual([{ name: "db", source: "d", state: "down" }, { name: "web", source: "d", state: "up" }]);
  });
  it("selectAdapters reports adapter.up per source", () => {
    const s = feed([rd("home", "adapter.up", true), rd("docker", "adapter.up", false)]);
    expect(selectAdapters(s)).toEqual([{ id: "docker", up: false }, { id: "home", up: true }]);
  });
  it("adapter.up booleans are not charted", () => {
    expect(feed([rd("home", "adapter.up", true)]).history.size).toBe(0);
  });

  it("selectContainers hides containers reported as gone", () => {
    const s = feed([rd("d", "docker.container.web.state", "up"), rd("d", "docker.container.canary.state", "gone")]);
    expect(selectContainers(s).map((c) => c.name)).toEqual(["web"]);
  });

  it("selectNetwork gathers UniFi devices, hides gone ones, and summarizes clients", () => {
    const s = feed([
      rd("unifi", "unifi.device.Gateway-Main.state", "up"), rd("unifi", "unifi.device.Gateway-Main.cpu.used_pct", 12), rd("unifi", "unifi.device.Gateway-Main.uplink.rx_mbps", 8),
      rd("unifi", "unifi.device.Garage-AP.state", "down"), rd("unifi", "unifi.device.Old.state", "gone"),
      rd("unifi", "unifi.clients.total", 6), rd("unifi", "unifi.clients.wired", 3), rd("unifi", "unifi.clients.wireless", 3), rd("unifi", "unifi.clients.guest", 1),
      rd("unifi", "unifi.devices.updatable", 2), rd("unifi", "unifi.controller.version", "10.6.109"),
    ]);
    const n = selectNetwork(s);
    expect(n.devices.map((d) => d.name)).toEqual(["Garage-AP", "Gateway-Main"]);
    expect(n.devices[1]).toMatchObject({ state: "up", cpu: 12, rx: 8 });
    expect(n.clients).toMatchObject({ total: 6, wired: 3, wireless: 3, guest: 1 });
    expect(n.updatable).toBe(2); expect(n.version).toBe("10.6.109");
  });
  it("selectNetwork is empty without UniFi data", () => {
    expect(selectNetwork(feed([rd("d", "x", 1)])).devices).toEqual([]);
  });

  it("selectMedia gathers the TV and Cast devices", () => {
    const s = feed([rd("tv", "tv.online", true), rd("tv", "tv.power", "standby"), rd("tv", "tv.model_class", "frame"),
      rd("cast", "cast.Living-room.online", true), rd("cast", "cast.Living-room.type", "hub"), rd("cast", "cast.Den.online", false)]);
    expect(selectMedia(s)).toEqual({
      tv: { online: true, power: "standby", modelClass: "frame" },
      cast: [{ name: "Den", online: false }, { name: "Living-room", online: true, type: "hub" }],
    });
  });
  it("selectMedia is empty without TV or Cast data", () => {
    expect(selectMedia(feed([rd("d", "x", 1)]))).toEqual({ cast: [] });
  });
});

describe("selectIrrigation", () => {
  it("collects Rain Bird readings and sorts zones numerically", () => {
    const s = feed([
      rd("rainbird", "rainbird.online", 1), rd("rainbird", "rainbird.zones.active", 1), rd("rainbird", "rainbird.rain_delay", 2), rd("rainbird", "rainbird.rain_sensor", 0),
      rd("rainbird", "rainbird.zone.10.running", 0), rd("rainbird", "rainbird.zone.2.running", 1),
    ]);
    expect(selectIrrigation(s)).toEqual({ online: true, zonesActive: 1, rainDelay: 2, rainSensor: false, zones: [{ n: 2, running: true }, { n: 10, running: false }] });
  });
  it("is undefined without Rain Bird data, and offline stays distinguishable", () => {
    expect(selectIrrigation(feed([rd("d", "x", 1)]))).toBeUndefined();
    expect(selectIrrigation(feed([rd("rainbird", "rainbird.online", 0)]))?.online).toBe(false);
  });
});

describe("selectLitterRobot", () => {
  it("gathers the safe litterrobot.* metrics per source", () => {
    const s = feed([rd("cat", "litterrobot.online", true), rd("cat", "litterrobot.status", "ready"), rd("cat", "litterrobot.waste_pct", 42), rd("cat", "litterrobot.litter_pct", 60),
      rd("cat", "litterrobot.cycles_since_empty", 17), rd("cat", "litterrobot.last_clean_age_s", 5400)]);
    expect(selectLitterRobot(s)).toEqual([{ id: "cat", online: true, status: "ready", waste: 42, litter: 60, cycles: 17, lastCleanAgeS: 5400 }]);
  });
  it("is empty without litterrobot data", () => {
    expect(selectLitterRobot(feed([rd("x", "homeserver.cpu.used_pct", 1)]))).toEqual([]);
  });
});
