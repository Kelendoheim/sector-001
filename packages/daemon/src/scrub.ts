import { isIPv6 } from "node:net";
import type { Config } from "./config.js";

/**
 * Pure, rule-list scrubber for captured fixtures. Same input -> same placeholder within one call.
 * Placeholders are recognisable (REDACTED_*, RFC 5737/3849 documentation ranges, locally-administered MACs)
 * and are left alone on a second pass, so scrub(scrub(x)) === scrub(x).
 */
export interface ScrubOptions { secrets?: readonly string[] }
export type ScrubStats = Record<string, number>;
export interface ScrubResult { value: unknown; stats: ScrubStats }

const MIN_SECRET = 4;
const isPlaceholder = (s: string) => s.startsWith("REDACTED_");

/** Normalised key names (lowercase alphanumerics) whose string values are replaced wholesale, and the placeholder kind. */
const KEY_KINDS: Record<string, string> = {
  ssid: "SSID", essid: "SSID", bssid: "MAC", mac: "MAC", macaddress: "MAC", hwaddr: "MAC",
  hostname: "HOST", hostName: "HOST", host: "HOST", devicename: "NAME", friendlyname: "NAME", name: "NAME", label: "NAME", alias: "NAME", displayname: "NAME",
  user: "USER", username: "USER", owner: "USER", account: "USER", email: "EMAIL",
  serial: "SERIAL", serialnumber: "SERIAL", sn: "SERIAL", imei: "SERIAL", udid: "SERIAL", deviceid: "SERIAL",
  password: "SECRET", passwd: "SECRET", pass: "SECRET", pwd: "SECRET", secret: "SECRET", token: "SECRET", apikey: "SECRET", accesstoken: "SECRET",
  refreshtoken: "SECRET", authorization: "SECRET", cookie: "SECRET", session: "SECRET", sessionid: "SECRET", bearer: "SECRET",
};
const keyKind = (k: string): string | undefined => KEY_KINDS[k.toLowerCase().replace(/[^a-z0-9]/g, "")];

const HOST_TLDS = "local|lan|home|arpa|internal|localdomain|localhost|corp|intranet|com|net|org|io|dev|app|co|us|uk|de|edu|gov|info|biz|me|cloud|tv";
const RE = {
  urlCred: /\/\/([^\s/@:]+):([^\s/@]+)@/g,
  jwt: /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g,
  bearer: /\b(bearer|basic)(\s+)([A-Za-z0-9._~+/=-]{8,})/gi,
  kv: /\b((?:x-)?api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret|password|passwd|pwd|cookie|session(?:id)?)(["']?\s*[=:]\s*["']?)([^\s"'&;,]{4,})/gi,
  email: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g,
  mac: /(?<![0-9a-f])(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}(?![0-9a-f])/gi,
  macDot: /(?<![0-9a-f.])[0-9a-f]{4}\.[0-9a-f]{4}\.[0-9a-f]{4}(?![0-9a-f.])/gi,
  ip4: /(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?!\.?\d)/g,
  ip6: /(?<![\w:.])(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}(?![\w:])/gi,
  host: new RegExp(`(?<![\\w.@-])(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)+(?:${HOST_TLDS})(?![\\w-])`, "gi"),
  hex: /(?<![0-9A-Za-z_])[0-9a-f]{32,}(?![0-9A-Za-z_])/gi,
  longToken: /(?<![0-9A-Za-z_.-])(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{28,}(?![0-9A-Za-z_-])/g,
  serial: /(?<![A-Za-z0-9_])(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{8,24}(?![A-Za-z0-9_])/g,
};

class Scrubber {
  readonly stats: ScrubStats = {};
  private readonly maps = new Map<string, Map<string, string>>();
  private readonly secretVariants: Array<[string, string]> = [];
  constructor(secrets: readonly string[]) {
    const uniq = [...new Set(secrets.filter((s) => typeof s === "string" && s.length >= MIN_SECRET))];
    uniq.sort((a, b) => b.length - a.length);
    for (const s of uniq) {
      const variants = new Set([s, encodeURIComponent(s), Buffer.from(s).toString("base64"), Buffer.from(s).toString("base64url"), Buffer.from(s).toString("base64").replace(/=+$/, "")]);
      for (const v of variants) if (v.length >= MIN_SECRET) this.secretVariants.push([v, s]);
    }
    this.secretVariants.sort((a, b) => b[0].length - a[0].length);
    const short = secrets.filter((s) => typeof s === "string" && s.length > 0 && s.length < MIN_SECRET).length;
    if (short) this.stats.skippedShortSecrets = short;
  }

  private place(kind: string, orig: string, make: (n: number) => string): string {
    let m = this.maps.get(kind);
    if (!m) this.maps.set(kind, (m = new Map()));
    let p = m.get(orig);
    if (p === undefined) { p = make(m.size + 1); m.set(orig, p); this.stats[kind] = (this.stats[kind] ?? 0) + 1; }
    return p;
  }
  private tag = (kind: string, orig: string) => this.place(kind, orig, (n) => `REDACTED_${kind.toUpperCase()}_${n}`);

  private ip4(o: string): string {
    if (/^(192\.0\.2|198\.51\.100|203\.0\.113)\.\d+$/.test(o)) return o;
    return this.place("ip4", o, (n) => {
      const i = n - 1, per = 254;
      if (i < per) return `192.0.2.${i + 1}`;
      if (i < 2 * per) return `198.51.100.${i - per + 1}`;
      if (i < 3 * per) return `203.0.113.${i - 2 * per + 1}`;
      const j = i - 3 * per; return `198.18.${Math.floor(j / per) % 256}.${(j % per) + 1}`;
    });
  }
  private ip6(o: string): string {
    if (!isIPv6(o) || /^2001:db8:/i.test(o)) return o;
    return this.place("ip6", o.toLowerCase(), (n) => `2001:db8::${n.toString(16)}`);
  }
  private mac(o: string): string {
    const norm = o.toLowerCase().replace(/[^0-9a-f]/g, "");
    const pretty = norm.match(/../g)!.join(":");
    if (pretty.startsWith("02:00:00:00:")) return o;
    return this.place("mac", norm, (n) => `02:00:00:00:${((n >> 8) & 255).toString(16).padStart(2, "0")}:${(n & 255).toString(16).padStart(2, "0")}`);
  }

  /** Apply every string rule, most specific first. */
  str(input: string): string {
    let s = input;
    for (const [v, orig] of this.secretVariants) if (s.includes(v)) s = s.split(v).join(this.tag("secret", orig));
    s = s.replace(RE.urlCred, (m, u: string, p: string) => (isPlaceholder(u) ? m : `//${this.tag("cred", `${u}:${p}`)}@`));
    s = s.replace(RE.jwt, (m) => this.tag("jwt", m));
    s = s.replace(RE.bearer, (m, scheme: string, ws: string, tok: string) => (isPlaceholder(tok) ? m : `${scheme}${ws}${this.tag("token", tok)}`));
    s = s.replace(RE.kv, (m, k: string, sep: string, v: string) => (isPlaceholder(v) ? m : `${k}${sep}${this.tag("token", v)}`));
    s = s.replace(RE.email, (m) => (/@example\.(com|org|net|invalid)$/i.test(m) ? m : this.place("email", m.toLowerCase(), (n) => `user${n}@example.com`)));
    s = s.replace(RE.mac, (m) => this.mac(m)).replace(RE.macDot, (m) => this.mac(m));
    s = s.replace(RE.ip4, (m) => this.ip4(m));
    s = s.replace(RE.ip6, (m) => this.ip6(m));
    s = s.replace(RE.host, (m) => (/(^|\.)example\.(com|org|net|invalid)$/i.test(m) && !/^[^.]+\.example\./i.test(m) ? m : /^host-\d+\.example\.invalid$/.test(m) ? m : this.place("host", m.toLowerCase(), (n) => `host-${n}.example.invalid`)));
    s = s.replace(RE.hex, (m) => this.tag("hex", m)).replace(RE.longToken, (m) => this.tag("token", m));
    s = s.replace(RE.serial, (m) => this.tag("serial", m));
    return s;
  }

  private hinted(kind: string, s: string): string {
    if (isPlaceholder(s) || s === "") return s;
    if (kind === "MAC" || kind === "EMAIL") { const r = this.str(s); return r !== s ? r : this.tag(kind.toLowerCase(), s); }
    return this.tag(kind.toLowerCase(), s);
  }

  walk(v: unknown, hint?: string): unknown {
    if (typeof v === "string") return hint ? this.hinted(hint, this.secretOnly(v)) : this.str(v);
    if (Array.isArray(v)) return v.map((x) => this.walk(x, hint));
    if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      // A Reading names its metric ("unifi.wlan.ssid"); the metric's last segment hints at the value's sensitivity.
      let valueHint: string | undefined;
      if (typeof o.metric === "string" && "value" in o) valueHint = keyKind(o.metric.split(".").at(-1) ?? "");
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(o)) {
        const kk = this.str(k);
        const h = keyKind(k) ?? (k === "value" ? valueHint : undefined);
        out[kk] = x === undefined ? undefined : this.walk(x, h && typeof x === "string" ? h : undefined);
        if (typeof x !== "string" && h && typeof x === "object") out[kk] = this.walk(x, h);
      }
      return out;
    }
    return v;
  }
  private secretOnly(s: string): string {
    for (const [v, orig] of this.secretVariants) if (s.includes(v)) s = s.split(v).join(this.tag("secret", orig));
    return s;
  }
}

export function scrub(value: unknown, opts: ScrubOptions = {}): ScrubResult {
  const sc = new Scrubber(opts.secrets ?? []);
  const out = sc.walk(value);
  return { value: out, stats: sc.stats };
}

const NOT_SECRET_KEYS = new Set(["id", "kind", "intervalms", "socketpath", "path", "basepath", "site", "cafile", "mode", "port", "insecuretls"]);

/** Every string the user configured that could identify them or authenticate (token, keys, passwords, hosts, labels). Never logged. */
export function collectSecrets(cfg: Config): string[] {
  const out = new Set<string>();
  const add = (s: string) => {
    if (s.length < MIN_SECRET) return;
    out.add(s);
    try { const u = new URL(s); if (u.hostname) out.add(u.hostname); } catch { /* not a URL */ }
  };
  const walk = (v: unknown, key = "") => {
    if (typeof v === "string") { if (!NOT_SECRET_KEYS.has(key.toLowerCase())) add(v); }
    else if (Array.isArray(v)) v.forEach((x) => walk(x, key));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, k);
  };
  if (cfg.server.token) add(cfg.server.token);
  for (const a of cfg.adapters) walk(a);
  return [...out];
}
