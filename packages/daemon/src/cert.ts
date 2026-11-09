import net from "node:net";
import tls from "node:tls";

export interface CertInfo { pem: string; fingerprint256: string; subject: string; validTo: string }

/** Fetch the certificate a host presents WITHOUT trusting it, so the user can compare the fingerprint to their console and pin it. */
export function fetchCertPem(host: string, port = 443, timeoutMs = 5000): Promise<CertInfo> {
  return new Promise((resolve, reject) => {
    const s = tls.connect({ host, port, rejectUnauthorized: false, ...(net.isIP(host) ? {} : { servername: host }), timeout: timeoutMs }, () => {
      const c = s.getPeerCertificate();
      s.end();
      if (!c?.raw) return reject(new Error("no certificate presented"));
      const b64 = c.raw.toString("base64").match(/.{1,64}/g)!.join("\n");
      resolve({ pem: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`, fingerprint256: c.fingerprint256, subject: JSON.stringify(c.subject), validTo: c.valid_to });
    });
    s.on("timeout", () => { s.destroy(); reject(new Error("timed out fetching certificate")); });
    s.on("error", reject);
  });
}
