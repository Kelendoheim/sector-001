import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Self-signed cert for a loopback fake device (openssl; SAN covers 127.0.0.1). */
export function makeCert(cn: string): { key: string; cert: string } {
  const dir = mkdtempSync(join(tmpdir(), "fake-tls-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-subj", `/CN=${cn}`, "-addext", "subjectAltName=IP:127.0.0.1", "-days", "2"], { stdio: "ignore" });
  return { key: readFileSync(join(dir, "k.pem"), "utf8"), cert: readFileSync(join(dir, "c.pem"), "utf8") };
}
