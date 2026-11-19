import { describe, expect, it } from "vitest";
import { scrub, collectSecrets } from "../src/scrub.js";

const s = (v: unknown, secrets: string[] = []) => scrub(v, { secrets }).value;

describe("scrub rules", () => {
  it("replaces IPv4 with stable documentation-range placeholders", () => {
    const out = s(["192.168.1.10", "10.0.0.1", "192.168.1.10"]) as string[];
    expect(out[0]).toBe(out[2]);
    expect(out[0]).not.toBe(out[1]);
    expect(out.join()).not.toMatch(/192\.168|10\.0\.0\.1/);
    expect(out[0]).toMatch(/^192\.0\.2\.\d+$/);
  });
  it("replaces IPv4 inside URLs and ip:port", () => {
    expect(s("https://192.168.1.1:8443/api/x") as string).toMatch(/^https:\/\/192\.0\.2\.1:8443\/api\/x$/);
  });
  it("replaces IPv6 incl. compressed and link-local", () => {
    for (const ip of ["fe80::1ff:fe23:4567:890a", "2001:4860:4860::8888", "::1", "2600:1700:abcd:1234:0:0:0:5"]) {
      const o = s(`addr ${ip} end`) as string;
      expect(o).toMatch(/^addr 2001:db8::[0-9a-f]+ end$/);
      if (ip !== "::1") expect(o).not.toContain(ip);
    }
  });
  it("replaces MACs in colon, dash and dot forms, consistently", () => {
    const o = s(["AA:BB:CC:11:22:33", "aa-bb-cc-11-22-33", "aabb.cc11.2233"]) as string[];
    expect(o.join()).not.toMatch(/aa.?bb.?cc/i);
    expect(o[0]).toBe(o[1]);
    expect(o[0]).toBe(o[2]);
    expect(o[0]).toMatch(/^02:00:00:00:00:[0-9a-f]{2}$/);
  });
  it("replaces emails, JWTs, bearer tokens, api keys", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.abcDEF123_-xyzABC";
    const o = s({ a: "mail bob.smith+x@gmail.com now", b: jwt, c: "Authorization: Bearer abc123DEF456ghi789", d: "api_key=sk_live_0123456789abcdef0123", e: "0123456789abcdef0123456789abcdef" }) as Record<string, string>;
    expect(JSON.stringify(o)).not.toMatch(/bob|gmail|eyJ|abc123DEF|sk_live|0123456789abcdef/);
  });
  it("replaces serial-looking tokens but leaves ISO timestamps, plain words and numbers", () => {
    const o = s("serial ABC123XYZ789 at 2026-11-19T10:00:00Z value 12345678 version 1.2.3") as string;
    expect(o).not.toContain("ABC123XYZ789");
    expect(o).toContain("2026-11-19T10:00:00Z");
    expect(o).toContain("12345678");
    expect(o).toContain("version 1.2.3");
  });
  it("replaces hostnames with known suffixes but keeps dotted metric names", () => {
    const o = s({ metric: "host.cpu.used_pct", h: "nas-basement.local", f: "printer.home.arpa", g: "mybox.example.com" }) as Record<string, string>;
    expect(o.metric).toBe("host.cpu.used_pct");
    expect(JSON.stringify(o)).not.toMatch(/nas-basement|printer|mybox/);
  });
  it("replaces values under sensitive keys wholesale, keeping the type", () => {
    const o = s({ ssid: "HomeWifi", hostname: "gandalf", password: "hunter22", name: "Dane's TV", count: 3, ok: true }) as Record<string, unknown>;
    expect(JSON.stringify(o)).not.toMatch(/HomeWifi|gandalf|hunter22|Dane/);
    expect(o.count).toBe(3);
    expect(o.ok).toBe(true);
  });
  it("applies key hints from a reading's metric name", () => {
    const o = s({ source: "u", metric: "unifi.wlan.ssid", value: "MyNetwork", at: 5 }) as { value: string; metric: string; at: number };
    expect(o.value).not.toContain("MyNetwork");
    expect(o.metric).toBe("unifi.wlan.ssid");
    expect(o.at).toBe(5);
  });
  it("replaces config secrets in values and keys, plain, url-encoded and base64", () => {
    const secret = "p@ss w0rd/Zz";
    const b64 = Buffer.from(secret).toString("base64");
    const o = JSON.stringify(s({ [`k-${secret}`]: [`x${secret}y`, encodeURIComponent(secret), b64] }, [secret]));
    expect(o).not.toContain(secret);
    expect(o).not.toContain(encodeURIComponent(secret));
    expect(o).not.toContain(b64);
  });
  it("secrets that are substrings of each other: longest wins, nothing leaks", () => {
    const o = JSON.stringify(s("abcd1234-longer abcd1234", ["abcd1234", "abcd1234-longer"]));
    expect(o).not.toContain("abcd1234");
  });
  it("is stable within a call, distinct across values, and idempotent", () => {
    const input = { a: "10.1.1.1", b: ["10.1.1.1", "10.1.1.2"], c: "aa:bb:cc:dd:ee:ff" };
    const once = s(input);
    expect(once).toEqual(s(input));
    expect(s(once)).toEqual(once);
    const r = once as { a: string; b: string[] };
    expect(r.b[0]).toBe(r.a);
    expect(r.b[1]).not.toBe(r.a);
  });
  it("does not mutate its input and preserves structure", () => {
    const input = { a: [1, "x", null, { b: "10.0.0.9", c: [true] }], d: undefined as unknown };
    const copy = JSON.parse(JSON.stringify(input));
    const out = s(input) as typeof input;
    expect(JSON.parse(JSON.stringify(input))).toEqual(copy);
    expect(Array.isArray(out.a)).toBe(true);
    expect((out.a as unknown[]).length).toBe(4);
    expect((out.a as unknown[])[0]).toBe(1);
    expect((out.a as unknown[])[2]).toBeNull();
  });
  it("reports counts without leaking originals", () => {
    const r = scrub({ a: "10.0.0.1", b: "aa:bb:cc:dd:ee:ff" }, { secrets: ["zzzz"] });
    expect(r.stats.ip4).toBe(1);
    expect(r.stats.mac).toBe(1);
    expect(JSON.stringify(r.stats)).not.toContain("10.0.0.1");
  });
});

// Property-style: deterministic PRNG, many random documents, nothing sensitive may survive.
function rng(seed: number) { return () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32; }
const hex = (r: () => number, n: number) => Array.from({ length: n }, () => "0123456789abcdef"[Math.floor(r() * 16)]).join("");
const alnum = (r: () => number, n: number) => Array.from({ length: n }, () => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789abcdefghjkmnpqrstuvwxyz"[Math.floor(r() * 50)]).join("");

describe("scrub properties", () => {
  it("no generated IP/MAC/secret/email/serial substring survives, shape is preserved", () => {
    const r = rng(42);
    for (let i = 0; i < 300; i++) {
      const ip4 = `${1 + Math.floor(r() * 222)}.${Math.floor(r() * 256)}.${Math.floor(r() * 256)}.${1 + Math.floor(r() * 254)}`;
      if (/^(192\.0\.2|198\.51\.100|203\.0\.113)\./.test(ip4)) continue;
      const ip6 = `fd${hex(r, 2)}:${hex(r, 4)}:${hex(r, 4)}::${hex(r, 3)}`;
      const mac = Array.from({ length: 6 }, () => hex(r, 2)).join(r() < 0.5 ? ":" : "-").toUpperCase();
      if (mac.toLowerCase().startsWith("02:00:00:00:00")) continue;
      const secret = alnum(r, 14) + "!";
      const email = `u${alnum(r, 6)}@${alnum(r, 5).toLowerCase()}.com`.toLowerCase();
      const serial = `${alnum(r, 3).toUpperCase()}${100 + Math.floor(r() * 899)}${alnum(r, 5).toUpperCase()}`;
      const doc = {
        id: i, list: [`ip ${ip4} and ${ip6}`, `mac=${mac}`, `contact ${email}`, `tok ${secret}`], nested: { sn: serial, url: `https://${ip4}:443/x?k=${encodeURIComponent(secret)}` }, ok: true, n: r(),
      };
      const out = scrub(doc, { secrets: [secret] }).value;
      const text = JSON.stringify(out);
      for (const bad of [ip4, ip6, mac, mac.toLowerCase(), email, secret, encodeURIComponent(secret), serial]) expect(text, bad).not.toContain(bad);
      expect(Object.keys(out as object)).toEqual(Object.keys(doc));
      expect((out as typeof doc).list).toHaveLength(4);
      expect((out as typeof doc).ok).toBe(true);
      expect((out as typeof doc).n).toBe(doc.n);
      expect(scrub(out, { secrets: [secret] }).value).toEqual(out);
    }
  });
});

describe("collectSecrets", () => {
  it("gathers token, adapter credentials, hosts and labels, but not ids/kinds/paths", () => {
    const got = collectSecrets({
      mode: "live", server: { host: "127.0.0.1", port: 1, token: "tok-0123456789abcdef" }, rules: [],
      adapters: [
        { id: "unifi", kind: "unifi", intervalMs: 1000, apiKey: "KEY-abc-123", baseUrl: "https://192.168.9.9", socketPath: "/var/run/docker.sock" },
        { id: "cast", kind: "cast", intervalMs: 1000, devices: [{ host: "10.9.9.9", label: "Living room" }] },
      ],
    } as never);
    expect(got).toEqual(expect.arrayContaining(["tok-0123456789abcdef", "KEY-abc-123", "https://192.168.9.9", "192.168.9.9", "10.9.9.9", "Living room"]));
    expect(got).not.toContain("unifi");
    expect(got).not.toContain("/var/run/docker.sock");
  });
});
