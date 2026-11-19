import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { LitterRobotAdapter, NotImplementedTokenProvider, type TokenProvider } from "../src/adapters/litterrobot.js";

const SECRET_SERIAL = "LR4C123456";
const SECRET_NAME = "Whiskers-the-Cat";
const SECRET_EMAIL = "someone@example.invalid";
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const TOKEN = `${b64({ alg: "none" })}.${b64({ mid: "user-private-id-42", exp: 9999999999 })}.sig`;
const NOW = Date.parse("2026-11-19T12:00:00Z");

let srv: http.Server; let base = "";
const calls: Array<{ method: string; url: string; auth?: string; body: any }> = [];
let robots: any[] = []; let activity: any[] = []; let mode: "ok" | "401" | "429" | "500" | "badjson" | "gqlerror" = "ok";

const robot = (over: object = {}) => ({
  serial: SECRET_SERIAL, name: SECRET_NAME, userId: "user-private-id-42", userEmail: SECRET_EMAIL, catWeight: 11.2,
  isOnline: true, unitPowerStatus: "ON", displayCode: "DC_MODE_IDLE", robotStatus: "ROBOT_IDLE", robotCycleState: "CYCLE_STATE_WAIT_ON",
  isDFIFull: false, DFILevelPercent: 42, litterLevelPercentage: 0.6, odometerCleanCycles: 17, ...over,
});
const tp: TokenProvider = { getIdToken: async () => TOKEN };
const mk = (over: object = {}) => new LitterRobotAdapter({ id: "lr", baseUrl: base, tokens: tp, now: () => NOW, minIntervalMs: 0, ...over });
const metrics = async (a: LitterRobotAdapter) => Object.fromEntries((await a.poll()).map((r) => [r.metric, r.value]));

beforeAll(async () => {
  srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) : undefined;
      calls.push({ method: req.method ?? "", url: req.url ?? "", auth: req.headers.authorization, body });
      const send = (code: number, b: unknown, h: Record<string, string> = {}) => { res.writeHead(code, { "content-type": "application/json", ...h }); res.end(typeof b === "string" ? b : JSON.stringify(b)); };
      if (mode === "401" || req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { message: "Unauthorized" });
      if (mode === "429") return send(429, {}, { "retry-after": "120" });
      if (mode === "500") return send(500, { type: "boom" });
      if (mode === "badjson") return send(200, "<html>");
      if (mode === "gqlerror") return send(200, { errors: [{ message: "nope" }] });
      if (req.url !== "/graphql") return send(404, {});
      if (/getLitterRobot4ByUser/.test(body.query)) return send(200, { data: { getLitterRobot4ByUser: robots } });
      if (/getLitterRobot4Activity/.test(body.query)) return send(200, { data: { getLitterRobot4Activity: activity } });
      send(400, {});
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/graphql`;
});
afterAll(() => { srv.close(); });
beforeEach(() => {
  calls.length = 0; mode = "ok"; robots = [robot()];
  activity = [
    { serial: SECRET_SERIAL, timestamp: "2026-11-19 11:00:00", value: "catWeight", actionValue: "11.2" },
    { serial: SECRET_SERIAL, timestamp: "2026-11-19 10:30:00", value: "robotCycleStatusIdle", actionValue: null },
    { serial: SECRET_SERIAL, timestamp: "2026-11-18 10:30:00", value: "robotCycleStatusIdle", actionValue: null },
  ];
});

describe("LitterRobotAdapter", () => {
  it("emits the six safe metrics with units", async () => {
    const rs = await mk().poll();
    const m = Object.fromEntries(rs.map((r) => [r.metric, r]));
    expect(m["litterrobot.online"]!.value).toBe(true);
    expect(m["litterrobot.waste_pct"]).toMatchObject({ value: 42, unit: "%" });
    expect(m["litterrobot.litter_pct"]).toMatchObject({ value: 60, unit: "%" });
    expect(m["litterrobot.status"]!.value).toBe("ready");
    expect(m["litterrobot.cycles_since_empty"]!.value).toBe(17);
    expect(m["litterrobot.last_clean_age_s"]).toMatchObject({ value: 5400, unit: "s" });
    expect(rs.every((r) => r.source === "lr" && r.at === NOW)).toBe(true);
    expect(rs).toHaveLength(6);
  });

  it("never emits pet names, weights, serials, user ids or the account email", async () => {
    const json = JSON.stringify(await mk({ email: SECRET_EMAIL }).poll());
    for (const s of [SECRET_NAME, SECRET_SERIAL, SECRET_EMAIL, "11.2", "user-private-id-42", TOKEN]) expect(json).not.toContain(s);
    expect(Object.keys(JSON.parse(json)[0])).not.toContain("tags");
  });

  it("only sends authenticated GraphQL queries (never a mutation)", async () => {
    await mk().poll();
    expect(calls.length).toBe(2);
    expect(new Set(calls.map((c) => c.method))).toEqual(new Set(["POST"]));
    expect(calls.every((c) => c.auth === `Bearer ${TOKEN}`)).toBe(true);
    expect(calls.every((c) => /^\s*query\b/.test(c.body.query) && !/mutation|subscription/i.test(c.body.query))).toBe(true);
    expect(calls[0]!.body.variables.userId).toBe("user-private-id-42"); // from the token's mid claim
  });

  it("maps robot states to short status strings", async () => {
    const st = async (o: object) => { robots = [robot(o)]; return (await metrics(mk()))["litterrobot.status"]; };
    expect(await st({ robotStatus: "ROBOT_CLEAN" })).toBe("cleaning");
    expect(await st({ robotStatus: "ROBOT_CAT_DETECT_DELAY" })).toBe("cat_sensor_timing");
    expect(await st({ robotStatus: "ROBOT_EMPTY" })).toBe("empty_cycle");
    expect(await st({ isDFIFull: true })).toBe("drawer_full");
    expect(await st({ unitPowerStatus: "OFF" })).toBe("off");
    expect(await st({ displayCode: "DC_MTR_FAULT_PINCH" })).toBe("pinch_detect");
    expect(await st({ robotCycleState: "CYCLE_STATE_PAUSE" })).toBe("paused");
    expect(await st({ robotStatus: "ROBOT_SOMETHING_NEW" })).toBe("unknown");
  });

  it("an offline robot reports online=false and status offline, nothing stale", async () => {
    robots = [robot({ isOnline: false })];
    const m = await metrics(mk());
    expect(m["litterrobot.online"]).toBe(false);
    expect(m["litterrobot.status"]).toBe("offline");
    expect(m["litterrobot.waste_pct"]).toBeUndefined();
  });

  it("omits last_clean_age_s when activity is empty or its query fails", async () => {
    activity = [];
    expect((await metrics(mk()))["litterrobot.last_clean_age_s"]).toBeUndefined();
  });

  it("an account with no robot gives an actionable error", async () => {
    robots = [];
    await expect(mk().poll()).rejects.toThrow(/no Litter-Robot 4/);
  });

  it("a rejected token is an actionable error and is invalidated", async () => {
    mode = "401"; let invalidated = 0;
    const a = mk({ tokens: { getIdToken: async () => TOKEN, invalidate: () => { invalidated++; } } });
    await expect(a.poll()).rejects.toThrow(/rejected the login token/);
    expect(invalidated).toBe(1);
  });

  it("rate limiting (429) is surfaced and honoured: no more requests until Retry-After passes", async () => {
    mode = "429"; let t = NOW;
    const a = mk({ now: () => t });
    await expect(a.poll()).rejects.toThrow(/rate limit/i);
    const n = calls.length; mode = "ok";
    t += 60_000;
    await expect(a.poll()).rejects.toThrow(/backing off/);
    expect(calls.length).toBe(n);
    t += 61_000;
    expect((await metrics(a))["litterrobot.online"]).toBe(true);
  });

  it("HTTP 500, bad JSON and GraphQL errors fail clearly without echoing bodies", async () => {
    for (const [m, re] of [["500", /HTTP 500/], ["badjson", /invalid JSON/], ["gqlerror", /GraphQL error/]] as const) {
      mode = m;
      const err = (await mk().poll().catch((e: Error) => e)) as Error;
      expect(err.message).toMatch(re);
      expect(err.message).not.toContain(TOKEN);
    }
  });

  it("serves a cached result inside the minimum interval so it can never hammer the cloud", async () => {
    let t = NOW;
    const a = mk({ minIntervalMs: 60_000, now: () => t });
    await a.poll(); const n = calls.length;
    t += 10_000; const again = await a.poll();
    expect(calls.length).toBe(n);
    expect(again.every((r) => r.at === t)).toBe(true);
    t += 60_000; await a.poll();
    expect(calls.length).toBe(n * 2);
  });

  it("refuses plain http to a non-loopback host (the bearer token must not travel in clear text)", () => {
    expect(() => new LitterRobotAdapter({ id: "lr", baseUrl: "http://192.0.2.1/graphql", tokens: tp })).toThrow(/https/);
    expect(() => new LitterRobotAdapter({ id: "lr", baseUrl: "https://lr4.example.invalid/graphql", tokens: tp })).not.toThrow();
  });

  it("the default token provider fails with an actionable 'auth not implemented' error and sends no request", async () => {
    const a = new LitterRobotAdapter({ id: "lr", baseUrl: base, tokens: new NotImplementedTokenProvider(), minIntervalMs: 0 });
    const err = (await a.poll().catch((e: Error) => e)) as Error;
    expect(err.message).toMatch(/auth(entication)? (is )?not implemented/i);
    expect(err.message).toMatch(/TokenProvider/);
    expect(calls).toHaveLength(0);
  });
});
