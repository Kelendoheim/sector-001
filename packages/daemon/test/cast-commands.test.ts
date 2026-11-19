import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import tls from "node:tls";
import type { AddressInfo } from "node:net";
import { CastAdapter } from "../src/adapters/cast.js";
import { FrameReader, NS, decodeCastMessage, encodeCastMessage } from "../src/adapters/castv2.js";
import { createAdapter } from "../src/registry.js";
import { makeCert } from "./tls-helper.js";

const cert = makeCert("fake-cast");
type Msg = ReturnType<typeof decodeCastMessage>;
let srv: tls.Server; let port = 0;
let seen: Array<{ ns: string; dst: string; j: Record<string, unknown> }> = [];
let behaviour: "ok" | "silent" | "garbage" | "idle" = "ok";

beforeAll(async () => {
  srv = tls.createServer({ key: cert.key, cert: cert.cert }, (sock) => {
    const rd = new FrameReader();
    const reply = (m: Msg, payload: unknown) => sock.write(encodeCastMessage({ source: "receiver-0", destination: m.source, namespace: m.namespace, payload: JSON.stringify(payload) }));
    sock.on("error", () => {});
    if (behaviour === "garbage") return void sock.write(Buffer.from([0xff, 0xff, 0xff, 0xff, 1, 2, 3]));
    sock.on("data", (d) => {
      for (const m of rd.push(d)) {
        const j = JSON.parse(m.payload) as Record<string, unknown>;
        seen.push({ ns: m.namespace, dst: m.destination, j });
        if (m.namespace === NS.connection || behaviour === "silent") continue;
        // ping the client mid-session to prove the PONG path
        sock.write(encodeCastMessage({ source: "receiver-0", destination: "*", namespace: NS.heartbeat, payload: '{"type":"PING"}' }));
        if (j.type === "SET_VOLUME") reply(m, { type: "RECEIVER_STATUS", requestId: j.requestId, status: { volume: j.volume } });
        if (j.type === "GET_STATUS") reply(m, { type: "RECEIVER_STATUS", requestId: j.requestId, status: behaviour === "idle" ? {} : { applications: [{ sessionId: "sess-1" }] } });
        if (j.type === "STOP") reply(m, { type: "RECEIVER_STATUS", requestId: j.requestId, status: {} });
      }
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  port = (srv.address() as AddressInfo).port;
});
afterAll(() => srv.close());
beforeEach(() => { seen = []; behaviour = "ok"; });
// The fake receiver logs frames asynchronously; let a finished test's connection drain so late frames cannot land in the next test's `seen`.
afterEach(() => new Promise((r) => setTimeout(r, 60)));

const mk = (commandsEnabled = true) => new CastAdapter({ id: "cast", commandsEnabled, timeoutMs: 800, devices: [{ host: "127.0.0.1", label: "Living room", controlPort: port }, { host: "127.0.0.1", label: "Dead", controlPort: 1 }] });

describe("castv2 codec", () => {
  it("matches reference protobuf bytes (generated with google.protobuf)", () => {
    const ref = "0800120873656e6465722d301a0a72656365697665722d30222375726e3a782d636173743a636f6d2e676f6f676c652e636173742e72656365697665722800323a7b2274797065223a225345545f564f4c554d45222c22726571756573744964223a312c22766f6c756d65223a7b226c6576656c223a302e357d7d";
    const e = encodeCastMessage({ source: "sender-0", destination: "receiver-0", namespace: NS.receiver, payload: '{"type":"SET_VOLUME","requestId":1,"volume":{"level":0.5}}' });
    expect(e.readUInt32BE(0)).toBe(e.length - 4);
    expect(e.subarray(4).toString("hex")).toBe(ref);
    expect(decodeCastMessage(Buffer.from(ref, "hex")).payload).toContain("SET_VOLUME");
  });
  it("decodes a binary payload > 127 bytes (multi-byte length) and reassembles split frames", () => {
    const hex = "08001201721a017322016e28013ac801" + Buffer.from(Array.from({ length: 200 }, (_, i) => i)).toString("hex");
    const m = decodeCastMessage(Buffer.from(hex, "hex"));
    expect(m.binary).toBe(true); expect(m.payload.length).toBeGreaterThan(0);
    const f = encodeCastMessage({ source: "a", destination: "b", namespace: "n", payload: "x".repeat(300) });
    const r = new FrameReader();
    expect(r.push(f.subarray(0, 3))).toEqual([]); expect(r.push(f.subarray(3, 50))).toEqual([]);
    expect(r.push(f.subarray(50))[0]!.payload).toHaveLength(300);
  });
  it("rejects oversized and truncated input", () => {
    expect(() => new FrameReader().push(Buffer.from([0x7f, 0xff, 0xff, 0xff]))).toThrow();
    expect(() => decodeCastMessage(Buffer.from([0x1a, 0x20, 0x41]))).toThrow();
  });
});

describe("Cast commands", () => {
  it("read-only unless enabled (adapter and registry)", () => {
    expect(mk(false).commands).toBeUndefined();
    const dev = [{ host: "127.0.0.1", label: "A" }];
    expect(createAdapter({ id: "c", kind: "cast", intervalMs: 5000, devices: dev }).commands).toBeUndefined();
    expect(createAdapter({ id: "c", kind: "cast", intervalMs: 5000, devices: dev, commands: { enabled: false, allow: ["cast.stop"], rateLimit: { perMinute: 5 }, autoConfirm: false } }).commands).toBeUndefined();
    const on = createAdapter({ id: "c", kind: "cast", intervalMs: 5000, devices: dev, commands: { enabled: true, allow: [], rateLimit: { perMinute: 5 }, autoConfirm: false } });
    expect(Object.keys(on.commands ?? {}).sort()).toEqual(["cast.mute", "cast.set-volume", "cast.stop"]);
    expect(Object.values(on.commands!).every((s) => s.physical)).toBe(true);
  });
  it("set-volume connects virtually then sends SET_VOLUME level", async () => {
    const r = await mk().execute("cast.set-volume", { device: "Living-room", level: 0.35 });
    expect(r.ok).toBe(true);
    await vi.waitFor(() => expect(seen.length).toBeGreaterThanOrEqual(2)); // the fake server may not have read frame 2 yet
    expect(seen[0]).toMatchObject({ ns: NS.connection, dst: "receiver-0", j: { type: "CONNECT" } });
    expect(seen[1]).toMatchObject({ ns: NS.receiver, dst: "receiver-0", j: { type: "SET_VOLUME", volume: { level: 0.35 } } });
  });
  it("mute sends muted only", async () => {
    expect((await mk().execute("cast.mute", { device: "Living-room", muted: true })).ok).toBe(true);
    await vi.waitFor(() => expect(seen.length).toBeGreaterThanOrEqual(2));
    expect(seen[1]!.j).toMatchObject({ type: "SET_VOLUME", volume: { muted: true } });
    expect(seen[1]!.j.volume).not.toHaveProperty("level");
  });
  it("stop reads status then stops the running session", async () => {
    expect((await mk().execute("cast.stop", { device: "Living-room" })).message).toBe("stopped");
    const real = seen.filter((s) => s.ns !== NS.heartbeat);
    expect(real.map((s) => s.j.type)).toEqual(["CONNECT", "GET_STATUS", "STOP"]);
    expect(real[2]!.j.sessionId).toBe("sess-1");
    expect(seen.some((s) => s.ns === NS.heartbeat && s.j.type === "PONG")).toBe(true); // answered the device's PING
  });
  it("stop with nothing running is ok and sends no STOP", async () => {
    behaviour = "idle";
    expect((await mk().execute("cast.stop", { device: "Living-room" })).message).toBe("nothing was running");
    expect(seen.filter((s) => s.ns !== NS.heartbeat).map((s) => s.j.type)).toEqual(["CONNECT", "GET_STATUS"]);
  });
  it("validates params: level range, device must be a configured label", () => {
    const a = mk();
    const sv = a.commands!["cast.set-volume"]!.paramsSchema;
    for (const level of [-0.1, 1.1, "0.5", NaN]) expect(sv.safeParse({ device: "Living-room", level }).success).toBe(false);
    expect(sv.safeParse({ device: "Nope", level: 0.5 }).success).toBe(false);
    expect(sv.safeParse({ device: "Living-room", level: 0, extra: 1 }).success).toBe(false);
    expect(a.commands!["cast.mute"]!.paramsSchema.safeParse({ device: "Living-room", muted: "yes" }).success).toBe(false);
  });
  it("fixed-text failures: unreachable, silent device, garbage reply", async () => {
    const a = mk();
    const dead = await a.execute("cast.mute", { device: "Dead", muted: true });
    expect(dead).toEqual({ ok: false, message: "Cast device unreachable" });
    behaviour = "silent";
    expect(await a.execute("cast.set-volume", { device: "Living-room", level: 0.1 })).toEqual({ ok: false, message: "Cast device did not answer in time" });
    behaviour = "garbage";
    const g = await a.execute("cast.set-volume", { device: "Living-room", level: 0.1 });
    expect(g.ok).toBe(false); expect(JSON.stringify(g)).not.toMatch(/127\.0\.0\.1|ECONN/);
  });
  it("a command refused by schema never touches the network", async () => {
    expect((await mk().execute("cast.set-volume", { device: "Living-room", level: 5 })).ok).toBe(false);
    expect(seen).toEqual([]);
  });
});
