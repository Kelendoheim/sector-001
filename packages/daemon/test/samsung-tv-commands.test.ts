import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import https from "node:https";
import { createSocket, type Socket } from "node:dgram";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import { SamsungTvAdapter, magicPacket, pairSamsungTv } from "../src/adapters/samsung-tv.js";
import { createAdapter } from "../src/registry.js";
import { makeCert } from "./tls-helper.js";

const TOKEN = "tok-SECRET-12345678";
const tls = makeCert("SmartViewSDK");
let srv: https.Server; let wss: WebSocketServer; let port = 0;
let urls: string[] = []; let frames: unknown[] = []; let mode: "ok" | "unauthorized" | "pair" = "ok";

beforeAll(async () => {
  srv = https.createServer({ key: tls.key, cert: tls.cert });
  wss = new WebSocketServer({ server: srv, perMessageDeflate: false });
  wss.on("connection", (ws, req) => {
    urls.push(req.url ?? "");
    const u = new URL(req.url ?? "", "https://x");
    const good = u.pathname === "/api/v2/channels/samsung.remote.control" && u.searchParams.get("token") === TOKEN && Buffer.from(u.searchParams.get("name") ?? "", "base64").toString() === "Sector 001";
    if (mode === "pair" && !u.searchParams.get("token")) return void ws.send(JSON.stringify({ event: "ms.channel.connect", data: { token: "new-token-1" } }));
    if (mode === "unauthorized" || !good) { ws.send(JSON.stringify({ event: "ms.channel.unauthorized", data: { token: TOKEN } })); return void ws.close(); }
    ws.send(JSON.stringify({ event: "ms.channel.connect", data: { clients: [] } }));
    ws.on("message", (d) => frames.push(JSON.parse(String(d))));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  port = (srv.address() as AddressInfo).port;
});
afterAll(() => { wss.close(); srv.close(); });
beforeEach(() => { urls = []; frames = []; mode = "ok"; });

const key = (k: string) => ({ method: "ms.remote.control", params: { Cmd: "Click", DataOfCmd: k, Option: "false", TypeOfRemote: "SendRemoteKey" } });
const mk = (extra: Partial<ConstructorParameters<typeof SamsungTvAdapter>[0]> = {}) =>
  new SamsungTvAdapter({ id: "tv", host: "127.0.0.1", commandsEnabled: true, token: TOKEN, controlPort: port, ca: tls.cert, keyGapMs: 1, timeoutMs: 2000, ...extra });

describe("Samsung TV commands", () => {
  it("read-only by default: no commands, no execute", () => {
    const a = new SamsungTvAdapter({ id: "tv", host: "127.0.0.1", token: TOKEN });
    expect(a.commands).toBeUndefined();
    const b = createAdapter({ id: "tv", kind: "samsung-tv", intervalMs: 5000, host: "127.0.0.1", token: TOKEN, mac: "AA:BB:CC:DD:EE:FF", commands: { enabled: false, allow: ["tv.key"], rateLimit: { perMinute: 5 }, autoConfirm: false } });
    expect(b.commands).toBeUndefined();
    const c = createAdapter({ id: "tv", kind: "samsung-tv", intervalMs: 5000, host: "127.0.0.1" });
    expect(c.commands).toBeUndefined();
  });
  it("declares four physical commands when enabled (registry wiring)", () => {
    const a = createAdapter({ id: "tv", kind: "samsung-tv", intervalMs: 5000, host: "127.0.0.1", token: TOKEN, commands: { enabled: true, allow: [], rateLimit: { perMinute: 5 }, autoConfirm: false } });
    expect(Object.keys(a.commands ?? {}).sort()).toEqual(["tv.key", "tv.power-off", "tv.power-on", "tv.volume"]);
    expect(Object.values(a.commands!).every((s) => s.physical)).toBe(true);
  });
  it("enabled without a token is an actionable config error", () => {
    expect(() => new SamsungTvAdapter({ id: "tv", host: "127.0.0.1", commandsEnabled: true })).toThrow(/SAMSUNG_TV_TOKEN/);
  });
  it("tv.key sends the exact remote-key JSON with name and token in the URL", async () => {
    const r = await mk().execute("tv.key", { key: "volup" });
    expect(r.ok).toBe(true);
    expect(frames).toEqual([key("KEY_VOLUP")]);
    expect(urls[0]).toContain(`token=${TOKEN}`);
  });
  it("rejects keys outside the allow-list at the schema and at execute", async () => {
    const a = mk();
    for (const k of ["KEY_VOLUP", "poweroff", "KEY_HDMI", "KEY_FACTORY", ""]) expect(a.commands!["tv.key"]!.paramsSchema.safeParse({ key: k }).success).toBe(false);
    expect((await a.execute("tv.key", { key: "KEY_FACTORY" })).ok).toBe(false);
    expect(frames).toEqual([]);
  });
  it("tv.volume steps 1-10, repeated keys on one connection", async () => {
    const a = mk();
    expect((await a.execute("tv.volume", { direction: "down", steps: 3 })).ok).toBe(true);
    expect(frames).toEqual([key("KEY_VOLDOWN"), key("KEY_VOLDOWN"), key("KEY_VOLDOWN")]);
    expect(urls.length).toBe(1);
    for (const steps of [0, 11, 1.5]) expect(a.commands!["tv.volume"]!.paramsSchema.safeParse({ direction: "up", steps }).success).toBe(false);
    expect(a.commands!["tv.volume"]!.paramsSchema.safeParse({ direction: "sideways" }).success).toBe(false);
    expect(a.commands!["tv.volume"]!.paramsSchema.parse({ direction: "up" })).toEqual({ direction: "up", steps: 1 });
  });
  it("tv.power-off sends KEY_POWER", async () => {
    expect((await mk().execute("tv.power-off", {})).ok).toBe(true);
    expect(frames).toEqual([key("KEY_POWER")]);
  });
  it("a refused token yields fixed text with no token or server text", async () => {
    mode = "unauthorized";
    const r = await mk().execute("tv.key", { key: "home" });
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/refused the pairing token/);
    expect(JSON.stringify(r)).not.toContain(TOKEN);
  });
  it("an untrusted self-signed cert is reported, and insecureTls accepts it", async () => {
    const bad = await mk({ ca: undefined }).execute("tv.key", { key: "home" });
    expect(bad).toEqual({ ok: false, message: expect.stringMatching(/certificate is not trusted/) });
    expect((await mk({ ca: undefined, insecureTls: true }).execute("tv.key", { key: "home" })).ok).toBe(true);
  });
  it("an unreachable TV gives fixed text without the host or token", async () => {
    const r = await mk({ controlPort: 1 }).execute("tv.key", { key: "home" });
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toMatch(new RegExp(`${TOKEN}|127\\.0\\.0\\.1|ECONN`));
  });
  it("pairSamsungTv returns the token issued on first connect", async () => {
    mode = "pair";
    expect(await pairSamsungTv({ host: "127.0.0.1", port, ca: tls.cert })).toBe("new-token-1");
  });
});

describe("Wake-on-LAN", () => {
  let udp: Socket; let udpPort = 0; let got: Buffer[] = [];
  beforeAll(async () => {
    udp = createSocket("udp4"); udp.on("message", (m) => got.push(m));
    await new Promise<void>((r) => udp.bind(0, "127.0.0.1", r));
    udpPort = (udp.address() as AddressInfo).port;
  });
  afterAll(() => udp.close());
  it("magicPacket is 6x FF then the MAC 16 times", () => {
    const p = magicPacket("aa:bb:cc:dd:ee:0f");
    expect(p.length).toBe(102);
    expect(p.subarray(0, 6)).toEqual(Buffer.alloc(6, 0xff));
    for (let i = 0; i < 16; i++) expect(p.subarray(6 + i * 6, 12 + i * 6).toString("hex")).toBe("aabbccddee0f");
    expect(() => magicPacket("nonsense")).toThrow();
  });
  it("tv.power-on sends the packet over UDP to the configured broadcast/port", async () => {
    got = [];
    const r = await mk({ mac: "AA-BB-CC-DD-EE-0F", broadcast: "127.0.0.1", wolPort: udpPort }).execute("tv.power-on", {});
    expect(r.ok).toBe(true);
    await new Promise((r2) => setTimeout(r2, 100));
    expect(got).toHaveLength(1);
    expect(got[0]!.equals(magicPacket("aa:bb:cc:dd:ee:0f"))).toBe(true);
  });
  it("tv.power-on without a mac fails cleanly; a bad mac fails at construction", async () => {
    expect((await mk().execute("tv.power-on", {})).ok).toBe(false);
    expect(() => mk({ mac: "zz" })).toThrow(/mac/);
  });
});
