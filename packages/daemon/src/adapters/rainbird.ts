import http from "node:http";
import { z } from "zod";
import type { Adapter, CommandResult, CommandSpec, Reading } from "@sector-001/core";
import { RainbirdCryptoError, buildRequest, decrypt, encrypt } from "./rainbird-crypto.js";
import { rainDelayQuery, runStationQuery, stopQuery, type WriteQuery } from "./rainbird-write.js";

/**
 * LIMITATION: written against pyrainbird's protocol and a fake LNK server only.
 * UNTESTED on real hardware until Dane's LAN daemon runs it (`bridge doctor` is the first real check).
 *
 * Rain Bird LNK WiFi module, local API. READ-ONLY unless constructed with `commands: true` (config `commands.enabled`).
 * The five status queries below are the only opcodes in this file; the three write opcodes live in rainbird-write.ts and are
 * reachable only through `execute()`, which refuses everything while commands are not enabled.
 * Gates for run-zone: zone must be one the controller reports, minutes 1..maxRunMinutes (<=60), at most one start per
 * 60 s, and a rolling one-hour minute budget. Stop is never rate-limited by these.
 */
export type RainbirdErrorKind = "auth" | "lockout" | "unreachable" | "busy" | "protocol";
export class RainbirdError extends Error {
  constructor(readonly kind: RainbirdErrorKind, message: string) { super(message); }
}

export interface RainbirdOptions {
  id: string; host: string; password: string; timeoutMs?: number; now?: () => number;
  /** Declare and allow write commands. Default false: provably read-only. */
  commands?: boolean;
  /** Longest single run, minutes. Default 15, hard cap 60. */
  maxRunMinutes?: number;
  /** Total requested run minutes allowed in any trailing hour. Default 45. */
  minuteBudget?: number;
  /** Minimum gap between run-zone starts. Default 60 000 ms. */
  debounceMs?: number;
  /** Wait before re-polling status after a write. Default 1000 ms. */
  settleMs?: number;
}
export const HARD_MAX_RUN_MINUTES = 60;
export const DEFAULT_MAX_RUN_MINUTES = 15;
export const DEFAULT_MINUTE_BUDGET = 45;
const HOUR_MS = 3_600_000;
const MAX_ZONE = 4 * 32;

/** The only SIP commands this adapter can send. Hex request, expected response code, byte length. */
const Q = {
  model: { cmd: () => "02", resp: "82", len: 1 },
  stations: { cmd: (p: number) => "03" + hex2(p), resp: "83", len: 2 },
  active: { cmd: (p: number) => "3F" + hex2(p), resp: "BF", len: 2 },
  rainDelay: { cmd: () => "36", resp: "B6", len: 1 },
  rainSensor: { cmd: () => "3E", resp: "BE", len: 1 },
} as const;
const hex2 = (n: number) => n.toString(16).toUpperCase().padStart(2, "0");
const MAX_PAGES = 4;

/** Mask is 8 hex chars per page, bytes in order; byte i bit j is zone (page*32 + i*8 + j + 1). */
export function zonesFromMask(maskHex: string, page = 0): number[] {
  const out: number[] = [];
  for (let i = 0; i + 2 <= maskHex.length; i += 2) {
    const byte = parseInt(maskHex.slice(i, i + 2), 16);
    for (let j = 0; j < 8; j++) if (byte & (1 << j)) out.push(page * 32 + (i / 2) * 8 + j + 1);
  }
  return out;
}

export class RainbirdAdapter implements Adapter {
  readonly kind = "rainbird";
  readonly id: string;
  private readonly host: string; private readonly port: number;
  private readonly timeoutMs: number; private readonly now: () => number;
  private known = new Set<number>();
  private readonly writeEnabled: boolean;
  private readonly maxRun: number; private readonly budget: number; private readonly debounceMs: number; private readonly settleMs: number;
  private runs: { at: number; minutes: number }[] = [];
  private lock: Promise<unknown> = Promise.resolve();
  readonly commands?: Readonly<Record<string, CommandSpec>>;

  constructor(private readonly o: RainbirdOptions) {
    this.id = o.id;
    this.writeEnabled = o.commands === true;
    this.maxRun = o.maxRunMinutes ?? DEFAULT_MAX_RUN_MINUTES;
    this.budget = o.minuteBudget ?? DEFAULT_MINUTE_BUDGET;
    this.debounceMs = o.debounceMs ?? 60_000; this.settleMs = o.settleMs ?? 1000;
    if (!Number.isInteger(this.maxRun) || this.maxRun < 1 || this.maxRun > HARD_MAX_RUN_MINUTES) throw new Error(`Rain Bird maxRunMinutes must be a whole number from 1 to ${HARD_MAX_RUN_MINUTES}`);
    if (!Number.isInteger(this.budget) || this.budget < 1 || this.budget > 240) throw new Error("Rain Bird minuteBudget must be a whole number from 1 to 240");
    if (!o.password) throw new Error("Rain Bird password is empty (set it via ${RAINBIRD_PASSWORD})");
    if (!o.host || /[/@\s]/.test(o.host) || o.host.includes("://")) throw new Error("Rain Bird host must be a bare hostname or IP (optionally host:port), without scheme or path");
    const m = /^(.+?)(?::(\d{1,5}))?$/.exec(o.host)!;
    this.host = m[1]!; this.port = m[2] ? Number(m[2]) : 80;
    this.now = o.now ?? Date.now; this.timeoutMs = o.timeoutMs ?? 8000;
    if (this.writeEnabled) {
      this.commands = {
        "sprinkler.run-zone": { name: "sprinkler.run-zone", description: `Run one sprinkler zone for 1 to ${this.maxRun} minutes`, physical: true, risk: "high", irrigation: true,
          paramsSchema: z.object({ zone: z.number().int().min(1).max(MAX_ZONE), minutes: z.number().int().min(1).max(this.maxRun) }).strict() },
        "sprinkler.stop": { name: "sprinkler.stop", description: "Stop all running sprinkler zones", physical: true, risk: "low", irrigation: false, paramsSchema: z.object({}).strict() },
        "sprinkler.rain-delay": { name: "sprinkler.rain-delay", description: "Set the rain delay in days (0 clears it)", physical: true, risk: "medium", irrigation: false,
          paramsSchema: z.object({ days: z.number().int().min(0).max(14) }).strict() },
      };
    }
  }

  private post(body: Buffer): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const req = http.request({
        method: "POST", hostname: this.host, port: this.port, path: "/stick", timeout: this.timeoutMs, agent: false,
        headers: { "Content-Type": "application/octet-stream", "Content-Length": body.length, Accept: "*/*", "Accept-Language": "en", "User-Agent": "RainBird/2.0 CFNetwork/811.5.4 Darwin/16.7.0" },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const s = res.statusCode ?? 0;
          if (s === 403) return reject(new RainbirdError("auth", "controller denied authentication: the RAINBIRD_PASSWORD is probably wrong (it is the LNK app password)"));
          if (s === 430) return reject(new RainbirdError("lockout", "controller is locked out after failed password attempts; wait ~15 minutes or power-cycle it, then fix the password"));
          if (s === 503) return reject(new RainbirdError("busy", "controller is busy; it will be retried on the next poll"));
          if (s !== 200) return reject(new RainbirdError("protocol", `controller returned HTTP ${s}`));
          resolve(Buffer.concat(chunks));
        });
      });
      req.on("timeout", () => req.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })));
      // Never forward e.message: Node embeds the address in it.
      req.on("error", (e: NodeJS.ErrnoException) => reject(new RainbirdError("unreachable", `controller unreachable (${e.code ?? "network error"}); check the host, that the module is powered and on Wi-Fi, and that this machine can reach it`)));
      req.end(body);
    });
  }

  /** One tunnelSip round trip. Returns the hex response string. */
  private async sip(q: { cmd: (p: number) => string; resp: string; len: number }, page = 0): Promise<string> {
    const data = q.cmd(page);
    const id = this.now() / 1000;
    const raw = await this.post(encrypt(buildRequest(id, "tunnelSip", { data, length: q.len }), this.o.password));
    let text: string;
    try { text = decrypt(raw, this.o.password); }
    catch (e) {
      if (e instanceof RainbirdCryptoError) throw new RainbirdError("auth", "could not decrypt the controller's reply: the RAINBIRD_PASSWORD is probably wrong");
      throw e;
    }
    let msg: { result?: { data?: unknown }; error?: { code?: number } };
    try { msg = JSON.parse(text) as typeof msg; } catch { throw new RainbirdError("protocol", "controller sent a reply that is not JSON"); }
    if (msg.error) {
      const c = msg.error.code;
      if (c === -32001) throw new RainbirdError("lockout", "controller is locked out after failed password attempts; wait ~15 minutes or power-cycle it, then fix the password");
      if (c === -32002) throw new RainbirdError("busy", "controller is busy; it will be retried on the next poll");
      throw new RainbirdError("protocol", `controller reported an error (code ${typeof c === "number" ? c : "unknown"})`);
    }
    const out = msg.result?.data;
    if (typeof out !== "string" || !/^[0-9A-Fa-f]*$/.test(out)) throw new RainbirdError("protocol", "controller reply is missing its data field");
    return out.toUpperCase();
  }

  private async expect(q: Parameters<RainbirdAdapter["sip"]>[0], minLen: number, page = 0): Promise<string> {
    const r = await this.sip(q, page);
    if (r.slice(0, 2) !== q.resp || r.length < minLen) throw new RainbirdError("protocol", r.slice(0, 2) === "00" ? "controller rejected the request (NACK)" : "controller sent an unexpected reply type");
    return r;
  }

  /** Zones set in a 32-per-page bitmask query. Stations: follows further pages only while the page's top zone is in use. Active: asks exactly as many pages as stations had. */
  private async zoneMask(q: typeof Q.stations | typeof Q.active, pages = MAX_PAGES, follow = true): Promise<{ zones: Set<number>; pages: number }> {
    const zones = new Set<number>(); let n = 0;
    for (let page = 0; page < pages; page++) {
      const mask = (await this.expect(q, 12, page)).slice(4, 12); n++;
      for (const z of zonesFromMask(mask, page)) zones.add(z);
      if (follow && !(parseInt(mask.slice(6, 8), 16) & 0x80)) break;
    }
    return { zones, pages: n };
  }

  // ---- commands (only reachable when constructed with commands: true) ----------------------------------------------

  async execute(name: string, params: unknown): Promise<CommandResult> {
    const spec = this.commands?.[name];
    if (!this.writeEnabled || !spec) return { ok: false, message: "command not available" };
    const p = spec.paramsSchema.safeParse(params);
    if (!p.success) return { ok: false, message: "invalid parameters" };
    const run = this.lock.then(() => this.runCommand(name, p.data as Record<string, number>), () => this.runCommand(name, p.data as Record<string, number>));
    this.lock = run.catch(() => undefined);
    return run;
  }

  private async runCommand(name: string, p: Record<string, number>): Promise<CommandResult> {
    try {
      if (name === "sprinkler.run-zone") return await this.runZone(p.zone!, p.minutes!);
      if (name === "sprinkler.stop") return await this.stopAll();
      if (name === "sprinkler.rain-delay") return await this.setRainDelay(p.days!);
      return { ok: false, message: "command not available" };
    } catch (e) {
      // Fixed text only: never forward controller or network text, host or password.
      const k = e instanceof RainbirdError ? e.kind : "protocol";
      const text: Record<RainbirdErrorKind, string> = { auth: "controller refused the password", lockout: "controller is locked out", unreachable: "controller unreachable", busy: "controller busy, try again", protocol: "controller reply was not understood" };
      return { ok: false, message: text[k] };
    }
  }

  /** Sends a write opcode; resolves only on a matching acknowledgement ("01" + echo of the opcode). */
  private async write(q: WriteQuery): Promise<void> {
    if (!this.writeEnabled) throw new RainbirdError("protocol", "commands are not enabled");
    const r = await this.sip(q);
    if (r.slice(0, 2) === "00") throw new RainbirdError("protocol", "controller rejected the request (NACK)");
    if (r.slice(0, 2) !== q.resp || r.slice(2, 4) !== q.opcode) throw new RainbirdError("protocol", "controller sent an unexpected reply type");
  }

  private async activeZones(): Promise<Set<number>> {
    if (this.known.size === 0) this.known = (await this.zoneMask(Q.stations)).zones;
    const pages = Math.max(1, ...[...this.known].map((z) => Math.ceil(z / 32)));
    return (await this.zoneMask(Q.active, pages, false)).zones;
  }
  private async settle(): Promise<void> { if (this.settleMs > 0) await new Promise((r) => setTimeout(r, this.settleMs)); }

  private async runZone(zone: number, minutes: number): Promise<CommandResult> {
    const avail = (await this.zoneMask(Q.stations)).zones;
    this.known = new Set([...this.known, ...avail]);
    if (!avail.has(zone)) return { ok: false, message: `zone ${zone} is not configured on this controller` };
    const t = this.now();
    this.runs = this.runs.filter((x) => t - x.at < HOUR_MS);
    const last = this.runs.reduce((m, x) => Math.max(m, x.at), -Infinity);
    if (t - last < this.debounceMs) return { ok: false, message: "refused: a zone was started less than 60 seconds ago" };
    const used = this.runs.reduce((s, x) => s + x.minutes, 0);
    if (used + minutes > this.budget) return { ok: false, message: `refused: would exceed the ${this.budget} minute hourly watering budget` };
    this.runs.push({ at: t, minutes }); // counted as soon as the request is sent, even if the reply is lost
    await this.write(runStationQuery(zone, minutes));
    for (let i = 0; i < 3; i++) {
      await this.settle();
      if ((await this.activeZones()).has(zone)) return { ok: true, message: `zone ${zone} running for ${minutes} min` };
    }
    return { ok: false, message: `controller acknowledged but zone ${zone} is not shown running; check the controller` };
  }

  private async stopAll(): Promise<CommandResult> {
    await this.write(stopQuery());
    for (let i = 0; i < 3; i++) {
      await this.settle();
      const act = await this.activeZones();
      if (act.size === 0) return { ok: true, message: "all zones stopped" };
    }
    return { ok: false, message: "controller acknowledged stop but zones still show running; check the controller" };
  }

  private async setRainDelay(days: number): Promise<CommandResult> {
    await this.write(rainDelayQuery(days));
    await this.settle();
    const got = parseInt((await this.expect(Q.rainDelay, 6)).slice(2, 6), 16);
    return got === days ? { ok: true, message: days === 0 ? "rain delay cleared" : `rain delay set to ${days} day${days === 1 ? "" : "s"}` } : { ok: false, message: `controller acknowledged but reports a rain delay of ${got} days` };
  }

  /** Throws a specific, actionable error (wrong password vs unreachable vs lockout); used by `bridge doctor`. */
  async diagnose(): Promise<void> { await this.expect(Q.model, 10); }

  async poll(): Promise<Reading[]> {
    const at = this.now(); const out: Reading[] = [];
    const push = (metric: string, value: number, unit?: string) => out.push({ source: this.id, metric: `rainbird.${metric}`, value, ...(unit ? { unit } : {}), at });
    try {
      await this.expect(Q.model, 10);
      const avail = await this.zoneMask(Q.stations);
      const available = avail.zones;
      const active = (await this.zoneMask(Q.active, avail.pages, false)).zones;
      const delay = await this.expect(Q.rainDelay, 6);
      let sensor: number | undefined;
      try { sensor = parseInt((await this.expect(Q.rainSensor, 4)).slice(2, 4), 16) ? 1 : 0; }
      catch (e) { if (!(e instanceof RainbirdError) || e.kind === "unreachable" || e.kind === "auth" || e.kind === "lockout") throw e; /* sensor not supported on this model */ }

      push("online", 1);
      const zones = new Set([...available, ...active]);
      push("zones.active", [...active].filter((z) => zones.has(z)).length);
      for (const z of [...zones].sort((a, b) => a - b)) push(`zone.${z}.running`, active.has(z) ? 1 : 0);
      for (const z of this.known) if (!zones.has(z)) push(`zone.${z}.running`, 0);
      this.known = zones;
      push("rain_delay", parseInt(delay.slice(2, 6), 16), "d");
      if (sensor !== undefined) push("rain_sensor", sensor);
      return out;
    } catch (e) {
      // A controller that is simply off or off-network is a state, not a config error: report offline.
      // Wrong password, lockout and protocol problems stay errors so `bridge doctor` explains them.
      if (e instanceof RainbirdError && e.kind === "unreachable") return [{ source: this.id, metric: "rainbird.online", value: 0, at }];
      throw e;
    }
  }
}
