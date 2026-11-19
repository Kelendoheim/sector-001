import http from "node:http";

export type LanGet = { kind: "ok"; status: number; body: string } | { kind: "unreachable" };

/** Plain-HTTP GET to a LAN device. Network failures resolve as `unreachable`; the response body is capped. Never sends anything but GET. */
export function lanGet(host: string, port: number, path: string, timeoutMs: number): Promise<LanGet> {
  return new Promise((resolve) => {
    const req = http.request({ method: "GET", hostname: host, port, path, timeout: timeoutMs, headers: { Accept: "application/json" }, agent: false }, (res) => {
      const chunks: Buffer[] = []; let n = 0;
      res.on("data", (c: Buffer) => { n += c.length; if (n > 256 * 1024) req.destroy(); else chunks.push(c); });
      res.on("end", () => resolve({ kind: "ok", status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", () => resolve({ kind: "unreachable" }));
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve({ kind: "unreachable" }));
    req.end();
  });
}

/** A bare hostname or IPv4/IPv6 literal: no scheme, path, port or whitespace. */
export const isBareHost = (h: string) => /^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(h) || /^[0-9a-fA-F:]+$/.test(h);
