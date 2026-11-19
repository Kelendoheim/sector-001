import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import http from "node:http";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { RainbirdAdapter, RainbirdError, zonesFromMask } from "../src/adapters/rainbird.js";
import { buildRequest, decrypt, encrypt } from "../src/adapters/rainbird-crypto.js";
import { GuardedAdapter } from "../src/adapters/breaker.js";
import { createAdapter } from "../src/registry.js";
import { redact } from "../src/doctor.js";

const PASSWORD = "fake-lnk-password";
const HOST_IP = "127.0.0.1";

// ---- known-answer vectors, produced by running pyrainbird's own encryption.py (main) with
// iv = 00..0f. Password "password" is the one pyrainbird's tests use. -----------------------------------------------
const KAT_PLAIN_REQ = '{"id": 1700000000.5, "jsonrpc": "2.0", "method": "tunnelSip", "params": {"data": "3F00", "length": 2}}';
const KAT_REQ_HEX = "52a95d81c61e2bb87abfc367a8425eb25fa46b39d23cc86b81e52c96b4c9ed24000102030405060708090a0b0c0d0e0fda26e1e5fa0708b84f83f26139ba9d05ecb3fb9250d0b77bccaf40ece36d5f2ca33604f2a7b51456cfce4cfcfda05c8fdb17fedf2f20a9cae343e1c1078cc35aca3021f862a1dbcb9173f39f1014371b52fa97366b26f4c2c3e5f5d901260253bb7131e446dbc2709457bebcdf8da18e";
const KAT_PLAIN_RESP = '{"jsonrpc": "2.0", "result": {"data": "BF0000000005", "length": 6}, "id": 1700000000.5}';
const KAT_RESP_HEX = "7286ecc5a2327e8051d0be640f68b45405e883ad10506649372b380ab5eb77cd000102030405060708090a0b0c0d0e0ffa8ef6b8034b99e5c512782e840c4861ba3b0159de6dea55fc2d2d5eae9c0d55621579da7589f02a184d816ece6ad4fb6ca7b540c77c5410e2d118fc2578e3bbf03572a0ebac657eaaa1be8fb36a56d9b9687f532e5fc6810899d288bbef2516";
const IV = Buffer.from("000102030405060708090a0b0c0d0e0f", "hex");

describe("rainbird crypto: known answers from pyrainbird", () => {
  it("encrypts exactly like pyrainbird (request)", () => {
    expect(encrypt(KAT_PLAIN_REQ, "password", IV).toString("hex")).toBe(KAT_REQ_HEX);
  });
  it("encrypts exactly like pyrainbird (response)", () => {
    expect(encrypt(KAT_PLAIN_RESP, "password", IV).toString("hex")).toBe(KAT_RESP_HEX);
  });
  it("decrypts pyrainbird output, stripping zero padding", () => {
    expect(decrypt(Buffer.from(KAT_RESP_HEX, "hex"), "password")).toBe(KAT_PLAIN_RESP);
    expect(decrypt(Buffer.from(KAT_REQ_HEX, "hex"), "password")).toBe(KAT_PLAIN_REQ);
  });
  it("buildRequest matches pyrainbird's json.dumps layout", () => {
    expect(buildRequest(1700000000.5, "tunnelSip", { data: "3F00", length: 2 })).toBe(KAT_PLAIN_REQ);
  });
  it("rejects a wrong password, a tampered body and a short body", () => {
    const f = Buffer.from(KAT_RESP_HEX, "hex");
    expect(() => decrypt(f, "nope")).toThrow();
    const t = Buffer.from(f); t[60] = (t[60] ?? 0) ^ 1;
    expect(() => decrypt(t, "password")).toThrow();
    expect(() => decrypt(f.subarray(0, 40), "password")).toThrow(/length/);
  });
  it("round-trips arbitrary lengths", () => {
    for (const n of [1, 15, 16, 17, 100]) { const s = "x".repeat(n); expect(decrypt(encrypt(s, "p"), "p")).toBe(s); }
  });
});

describe("zone bitmask decoding (vectors from pyrainbird tests)", () => {
  it.each([["00000000", []], ["00010000", [9]], ["00000001", [25]], ["00000002", [26]], ["00381000", [12, 13, 14, 21]], ["01000000", [1]]] as const)("%s", (mask, zones) => {
    expect(zonesFromMask(mask)).toEqual(zones);
  });
  it("applies the page offset", () => { expect(zonesFromMask("01000000", 1)).toEqual([33]); });
});

// ---- fake LNK server: same encrypted protocol, implemented independently of the adapter's request path -----------
interface Fake { available: string[]; active: string[]; rainDelay: number; sensor: number | "nack"; model: string; mode: "ok" | "403" | "430" | "503" | "garbage" | "rpc-busy" }
let srv: http.Server; let port = 0;
let fake: Fake; let seen: string[]; let bodies: Buffer[];
const reset = () => {
  seen = []; bodies = [];
  fake = { available: ["0F000000"], active: ["00000000"], rainDelay: 0, sensor: 0, model: "820006090C", mode: "ok" };
};
beforeAll(async () => {
  srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks); bodies.push(body);
      if (req.method !== "POST" || req.url !== "/stick") { res.writeHead(404).end(); return; }
      if (fake.mode === "403") { res.writeHead(403).end(); return; }
      if (fake.mode === "430") { res.writeHead(430).end(); return; }
      if (fake.mode === "503") { res.writeHead(503).end(); return; }
      let rpc: { id: number; method: string; params: { data: string; length: number } };
      try { rpc = JSON.parse(decrypt(body, PASSWORD)); } catch { res.writeHead(403).end(); return; } // like a real LNK: bad key => denied
      seen.push(rpc.params.data);
      const reply = (result: object | null, error?: object) => {
        const j = JSON.stringify(error ? { jsonrpc: "2.0", error, id: rpc.id } : { jsonrpc: "2.0", result, id: rpc.id });
        res.writeHead(200, { "content-type": "application/octet-stream" }).end(encrypt(j, PASSWORD));
      };
      if (fake.mode === "garbage") { res.writeHead(200).end(Buffer.from("not encrypted at all, no")); return; }
      if (fake.mode === "rpc-busy") return reply(null, { code: -32002, message: "busy" });
      if (rpc.method !== "tunnelSip") return reply(null, { code: -32601, message: "no" });
      const d = rpc.params.data; const page = parseInt(d.slice(2, 4) || "0", 16);
      const out = (data: string) => reply({ data, length: data.length / 2 });
      switch (d.slice(0, 2)) {
        case "02": return out(fake.model);
        case "03": return out(`83${page.toString(16).padStart(2, "0").toUpperCase()}${fake.available[page] ?? "00000000"}`);
        case "3F": return out(`BF${page.toString(16).padStart(2, "0").toUpperCase()}${fake.active[page] ?? "00000000"}`);
        case "36": return out(`B6${fake.rainDelay.toString(16).padStart(4, "0").toUpperCase()}`);
        case "3E": return fake.sensor === "nack" ? out("00") : out(`BE${(fake.sensor as number).toString(16).padStart(2, "0")}`);
        default: return out("00");
      }
    });
  });
  await new Promise<void>((r) => srv.listen(0, HOST_IP, r));
  port = (srv.address() as AddressInfo).port;
});
afterAll(() => { srv.close(); });
beforeEach(reset);

const mk = (over: object = {}) => new RainbirdAdapter({ id: "rb", host: `${HOST_IP}:${port}`, password: PASSWORD, now: () => 1_700_000_000_000, ...over });
const byMetric = async (a: RainbirdAdapter) => Object.fromEntries((await a.poll()).map((r) => [r.metric, r.value]));

describe("RainbirdAdapter against a fake LNK server", () => {
  it("reports online, zones, rain delay and sensor", async () => {
    fake.active = ["05000000"]; fake.rainDelay = 3; fake.sensor = 1;
    const m = await byMetric(mk());
    expect(m).toMatchObject({ "rainbird.online": 1, "rainbird.zones.active": 2, "rainbird.zone.1.running": 1, "rainbird.zone.2.running": 0, "rainbird.zone.3.running": 1, "rainbird.zone.4.running": 0, "rainbird.rain_delay": 3, "rainbird.rain_sensor": 1 });
    expect(Object.keys(m).filter((k) => /zone\.\d+\.running/.test(k))).toHaveLength(4);
  });
  it("tags readings with source, unit and timestamp", async () => {
    const rs = await mk().poll();
    expect(rs.every((r) => r.source === "rb" && r.at === 1_700_000_000_000)).toBe(true);
    expect(rs.find((r) => r.metric === "rainbird.rain_delay")?.unit).toBe("d");
  });
  it("omits rain_sensor when the model NACKs it", async () => {
    fake.sensor = "nack";
    const m = await byMetric(mk());
    expect(m["rainbird.online"]).toBe(1); expect("rainbird.rain_sensor" in m).toBe(false);
  });
  it("follows a second page of stations when the first page is full", async () => {
    fake.available = ["00000080", "01000000"]; // zone 32 in use => ask page 1
    fake.active = ["00000000", "01000000"];
    const m = await byMetric(mk());
    expect(m["rainbird.zone.33.running"]).toBe(1);
    expect(m["rainbird.zones.active"]).toBe(1);
  });
  it("sends ONLY read-only status queries (no irrigation commands exist)", async () => {
    await mk().poll();
    expect(new Set(seen.map((d) => d.slice(0, 2)))).toEqual(new Set(["02", "03", "3F", "36", "3E"]));
    // pyrainbird write opcodes: 38 run program, 39 run station, 3A test, 40 stop, 37 rain delay set, 42 advance, 31 budget set
    expect(seen.some((d) => /^(38|39|3A|40|37|42|31|21|0C)/i.test(d))).toBe(false);
  });
  it("the adapter source contains no irrigation command", () => {
    const src = readFileSync(new URL("../src/adapters/rainbird.ts", import.meta.url), "utf8");
    for (const w of ["ManuallyRun", "StopIrrigation", "RainDelaySet", "TestStations", "AdvanceStation", "WaterBudgetSet", "SetSchedule"]) expect(src).not.toContain(w);
    expect(src).not.toMatch(/commands\s*[:=]/);
  });
  it("request bodies on the wire are encrypted (no plaintext method names)", async () => {
    await mk().poll();
    expect(bodies.length).toBeGreaterThan(3);
    for (const b of bodies) { expect(b.toString("latin1")).not.toContain("tunnelSip"); expect(b.length % 16).toBe(0); }
  });
});

const fail = async (p: Promise<unknown>): Promise<RainbirdError> => { try { await p; } catch (e) { return e as RainbirdError; } throw new Error("expected a rejection"); };

describe("errors are actionable and distinguish password from network", () => {
  it("wrong password => auth error naming the env var, not the password", async () => {
    const e = await fail(mk({ password: "totally-wrong-pw" }).poll());
    expect(e).toBeInstanceOf(RainbirdError);
    expect(e.kind).toBe("auth"); expect(e.message).toMatch(/RAINBIRD_PASSWORD/);
    expect(e.message).not.toContain("totally-wrong-pw"); expect(e.message).not.toContain(PASSWORD);
  });
  it("lockout (HTTP 430) is its own error", async () => {
    fake.mode = "430";
    const e = await fail(mk().poll());
    expect(e.kind).toBe("lockout"); expect(e.message).toMatch(/locked out/);
  });
  it("a reply we cannot decrypt is reported as a probable wrong password", async () => {
    fake.mode = "garbage";
    const e = await fail(mk().poll());
    expect(e.kind).toBe("auth");
  });
  it("busy controller (503 or rpc -32002) is a distinct, retryable error", async () => {
    fake.mode = "503"; expect((await fail(mk().poll())).kind).toBe("busy");
    fake.mode = "rpc-busy"; expect((await fail(mk().poll())).kind).toBe("busy");
  });
  it("unreachable => rainbird.online 0 (not an exception) and the diagnosis says unreachable, with no address", async () => {
    const dead = http.createServer(); await new Promise<void>((r) => dead.listen(0, HOST_IP, r));
    const deadPort = (dead.address() as AddressInfo).port; await new Promise((r) => dead.close(r));
    const a = mk({ host: `${HOST_IP}:${deadPort}` });
    expect(await a.poll()).toEqual([{ source: "rb", metric: "rainbird.online", value: 0, at: 1_700_000_000_000 }]);
    const e = await fail(a.diagnose());
    expect(e.kind).toBe("unreachable"); expect(e.message).toMatch(/unreachable/);
    expect(e.message).not.toContain(HOST_IP); expect(e.message).not.toContain(String(deadPort));
  });
  it("rejects malformed hosts and empty passwords at construction, without echoing the password", () => {
    expect(() => mk({ host: "http://x/y" })).toThrow(/bare hostname/);
    expect(() => mk({ password: "" })).toThrow(/RAINBIRD_PASSWORD/);
  });
});

describe("no private identifiers leak", () => {
  it("readings never contain the host, password, or serial; errors neither", async () => {
    fake.model = "820006090C";
    const rs = await mk().poll();
    const blob = JSON.stringify(rs);
    for (const secret of [PASSWORD, HOST_IP, String(port), "8963", "tunnelSip"]) expect(blob).not.toContain(secret);
    expect(rs.every((r) => /^rainbird\.(online|zones\.active|zone\.\d+\.running|rain_delay|rain_sensor)$/.test(r.metric))).toBe(true);
    expect(rs.every((r) => r.tags === undefined)).toBe(true);
  });
  it("through GuardedAdapter a wrong password yields only adapter.up=false with no text", async () => {
    const g = new GuardedAdapter(mk({ password: "wrongwrong" }));
    const rs = await g.poll();
    expect(rs).toHaveLength(1); expect(rs[0]).toMatchObject({ metric: "adapter.up", value: false });
    expect(JSON.stringify(rs)).not.toMatch(/wrongwrong|127\.0\.0\.1/);
  });
  it("doctor redaction hides a password echoed in text", () => {
    expect(redact("failed password=hunter2 on host")).not.toContain("hunter2");
  });
});

describe("registry", () => {
  it("creates a rainbird adapter from config (password injected from env by config loader)", () => {
    const a = createAdapter({ id: "rb", kind: "rainbird", intervalMs: 5000, host: "192.168.1.50", password: "x" });
    expect(a.kind).toBe("rainbird");
  });
});
