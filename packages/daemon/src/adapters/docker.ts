import http from "node:http";
import type { Adapter, Reading } from "@sector-001/core";

export const normalizeName = (n: string) => n.replace(/^\//, "").replace(/[^A-Za-z0-9_-]/g, "-");

export interface DockerOptions { id: string; socketPath?: string; now?: () => number; timeoutMs?: number }

function getJson(socketPath: string, path: string, timeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path, method: "GET", timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        if (res.statusCode !== 200) return reject(new Error(`container API returned ${res.statusCode}`));
        try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { reject(new Error("container API returned invalid JSON")); }
      });
    });
    req.on("timeout", () => req.destroy(new Error("container API timed out")));
    req.on("error", reject);
    req.end();
  });
}

interface Ctr { Names?: string[]; State?: string; Status?: string }

/** Docker-compatible engine API over a unix socket (works with Docker and Podman's compat socket). Read-only. */
export class DockerAdapter implements Adapter {
  readonly kind = "docker";
  readonly id: string;
  private readonly socketPath: string;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private known = new Set<string>();
  constructor(o: DockerOptions) {
    this.id = o.id; this.socketPath = o.socketPath ?? "/var/run/docker.sock"; this.now = o.now ?? Date.now; this.timeoutMs = o.timeoutMs ?? 4000;
  }
  async poll(): Promise<Reading[]> {
    const at = this.now();
    const list = (await getJson(this.socketPath, "/containers/json?all=1", this.timeoutMs)) as Ctr[];
    if (!Array.isArray(list)) throw new Error("unexpected container list shape");
    const out: Reading[] = []; let running = 0;
    const seen = new Set<string>();
    for (const c of list) {
      const name = normalizeName(c.Names?.[0] ?? "unknown");
      const unhealthy = /\(unhealthy\)/.test(c.Status ?? "");
      const up = c.State === "running" && !unhealthy;
      seen.add(name);
      if (c.State === "running") running++;
      out.push({ source: this.id, metric: `docker.container.${name}.state`, value: up ? "up" : "down", at });
    }
    // A removed container vanishes from the list; say so once so the UI and alerts do not keep its last state forever.
    for (const name of this.known) if (!seen.has(name)) out.push({ source: this.id, metric: `docker.container.${name}.state`, value: "gone", at });
    this.known = seen;
    out.push({ source: this.id, metric: "docker.containers.running", value: running, at });
    out.push({ source: this.id, metric: "docker.containers.total", value: list.length, at });
    return out;
  }
}
