import http from "node:http";
import https from "node:https";

export const MAX_BODY = 1024 * 1024;

export interface InfraRequest {
  url: URL; method: "GET" | "POST" | "DELETE"; path: string; headers?: Record<string, string>; body?: string;
  agent?: http.Agent; timeoutMs: number; label: string;
}
export interface InfraResponse { status: number; body: string }

const TLS_CODES = ["DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "CERT_HAS_EXPIRED", "ERR_TLS_CERT_ALTNAME_INVALID", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY"];

/** Shared bounded request helper for the infra adapters. Errors carry fixed text only (never URLs, headers or bodies). */
export function infraRequest(r: InfraRequest): Promise<InfraResponse> {
  const lib = r.url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request({
      agent: r.agent, method: r.method, hostname: r.url.hostname, port: r.url.port || (r.url.protocol === "https:" ? 443 : 80), path: r.path, timeout: r.timeoutMs,
      headers: { Accept: "application/json", ...(r.body !== undefined ? { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(r.body)) } : {}), ...r.headers },
    }, (res) => {
      const chunks: Buffer[] = []; let n = 0;
      res.on("data", (c: Buffer) => { n += c.length; if (n > MAX_BODY) { req.destroy(new Error(`${r.label} response too large`)); } else chunks.push(c); });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", () => reject(new Error(`${r.label} connection dropped`)));
    });
    req.on("timeout", () => req.destroy(new Error(`${r.label} timed out`)));
    req.on("error", (e: NodeJS.ErrnoException) => {
      if (e.message.endsWith("response too large")) return reject(e);
      if (e.code && TLS_CODES.includes(e.code)) return reject(new Error(`${r.label} certificate is not trusted (${e.code}); pin it with: pnpm run pin-cert <host> and set caFile`));
      if (e.message.endsWith("timed out")) return reject(e);
      reject(new Error(`${r.label} is unreachable${e.code ? ` (${e.code})` : ""}`));
    });
    if (r.body !== undefined) req.write(r.body);
    req.end();
  });
}

export function parseJson<T>(body: string, label: string): T {
  try { return JSON.parse(body) as T; } catch { throw new Error(`${label} returned invalid JSON`); }
}

export const round1 = (n: number) => Math.round(n * 10) / 10;
