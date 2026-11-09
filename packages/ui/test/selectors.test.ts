import { describe, expect, it } from "vitest";
import type { Reading } from "@sector-001/core";
import { initialState, reduce, selectNodes, selectContainers, selectAdapters } from "../src/lib/store.js";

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
});
