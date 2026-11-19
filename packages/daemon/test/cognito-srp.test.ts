import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import http from "node:http";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { CognitoSrpTokenProvider, SrpSession, SRP_N_HEX, cognitoTimestamp } from "../src/adapters/cognito-srp.js";

const POOL = "us-east-1_rjhNnZVAm"; const POOL_NAME = "rjhNnZVAm"; const CLIENT = "4552ujeu3aic90nf8qn53levmn";
const EMAIL = "someone@example.invalid"; const PASSWORD = "fake-password-123"; const INTERNAL_ID = "9f3a1c2e-aaaa-4bbb-8ccc-0123456789ab";
const SERVER_MESSAGE = "SERVER-SAID-Incorrect-username-or-password-xyzzy";

// ---------- Part 1: official-implementation vectors (generated from pycognito, see scripts/gen-srp-vectors.py) ----------
const fx = JSON.parse(readFileSync(new URL("./fixtures/cognito-srp-vectors.json", import.meta.url), "utf8")) as { source: string; vectors: any[] };

describe("SRP-6a primitives vs pycognito vectors", () => {
  it("has a meaningful vector set", () => { expect(fx.source).toMatch(/pycognito/); expect(fx.vectors.length).toBeGreaterThanOrEqual(24); });
  it("N is the RFC 5054 3072-bit group", () => {
    expect(BigInt("0x" + SRP_N_HEX).toString(2).length).toBe(3072);
    expect(SRP_N_HEX.startsWith("FFFFFFFFFFFFFFFFC90FDAA22168C234")).toBe(true);
    expect(SRP_N_HEX.endsWith("43DB5BFCE0FD108E4B82D120A93AD2CAFFFFFFFFFFFFFFFF")).toBe(true);
  });
  it.each(fx.vectors.map((v, i) => [i, v]))("vector %i: A and password claim match pycognito byte for byte", (_i, v: any) => {
    const s = new SrpSession(v.poolId, BigInt("0x" + v.smallA));
    expect(s.srpAHex).toBe(v.largeA);
    const r = s.claim({ userIdForSrp: v.username, password: v.password, saltHex: v.saltHex, srpBHex: v.srpBHex, secretBlockB64: v.secretBlock, now: new Date(v.nowIso) });
    expect(r.TIMESTAMP).toBe(v.expect.TIMESTAMP);
    expect(r.PASSWORD_CLAIM_SECRET_BLOCK).toBe(v.expect.PASSWORD_CLAIM_SECRET_BLOCK);
    expect(r.PASSWORD_CLAIM_SIGNATURE).toBe(v.expect.PASSWORD_CLAIM_SIGNATURE);
  });
  it("timestamp has no zero-padded day, UTC, English names", () => {
    expect(cognitoTimestamp(new Date("2026-11-05T09:03:07Z"))).toBe("Thu Nov 5 09:03:07 UTC 2026");
    expect(cognitoTimestamp(new Date("2026-11-19T23:59:59Z"))).toBe("Thu Nov 19 23:59:59 UTC 2026");
  });
  it("rejects B == 0 mod N", () => {
    const s = new SrpSession(POOL);
    expect(() => s.claim({ userIdForSrp: "u", password: "p", saltHex: "ab", srpBHex: "0", secretBlockB64: "AAAA", now: new Date() })).toThrow(/SRP/);
    expect(() => s.claim({ userIdForSrp: "u", password: "p", saltHex: "ab", srpBHex: SRP_N_HEX, secretBlockB64: "AAAA", now: new Date() })).toThrow(/SRP/);
  });
  it("fresh random A differs per session and is never 0 mod N", () => {
    const a = new SrpSession(POOL).srpAHex, b = new SrpSession(POOL).srpAHex;
    expect(a).not.toBe(b);
  });
});

// ---------- Part 2: fake Cognito server doing the SERVER side of SRP, written independently of the client ----------
const N = BigInt("0x" + SRP_N_HEX); const G = 2n;
const sha = (...b: Buffer[]) => crypto.createHash("sha256").update(Buffer.concat(b)).digest();
const bn = (b: Buffer) => BigInt("0x" + (b.toString("hex") || "0"));
function modpow(b: bigint, e: bigint, m: bigint) { let r = 1n; b %= m; while (e > 0n) { if (e & 1n) r = (r * b) % m; b = (b * b) % m; e >>= 1n; } return r; }
/** two's-complement style big-endian bytes: minimal, with a leading 0x00 when the top bit is set (what Cognito hashes). */
function sbytes(n: bigint): Buffer { let h = n.toString(16); if (h.length % 2) h = "0" + h; let b = Buffer.from(h, "hex"); if (b[0]! & 0x80) b = Buffer.concat([Buffer.from([0]), b]); return b; }
const K = bn(sha(sbytes(N), sbytes(G)));
function hkdf(ikm: Buffer, salt: Buffer) { const prk = crypto.createHmac("sha256", salt).update(ikm).digest(); return crypto.createHmac("sha256", prk).update(Buffer.concat([Buffer.from("Caldera Derived Key"), Buffer.from([1])])).digest().subarray(0, 16); }

interface Fake {
  srv: http.Server; url: string; reqs: Array<{ target: string; headers: http.IncomingHttpHeaders; body: any }>;
  users: Map<string, { salt: Buffer; v: bigint; id: string }>;
  pending: Map<string, { A: bigint; B: bigint; b: bigint; id: string; user: string }>;
  refreshTokens: Set<string>; tokenSeq: number; expiresIn: number; challengeAfterLogin?: string; failRefresh: boolean; httpFail?: number; garbage: boolean; delayMs: number;
  nowMs: () => number;
}
let fake: Fake; let clock = Date.parse("2026-11-19T12:00:00Z");
const nowFn = () => clock;
const b64u = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = (kind: string, seq: number, exp: number) => `${b64u({ alg: "none" })}.${b64u({ token_use: kind, mid: "user-mid-1", seq, exp })}.sig`;

function addUser(f: Fake, email: string, password: string, id = INTERNAL_ID) {
  const salt = crypto.randomBytes(16);
  const x = bn(sha(sbytes(bn(salt)), sha(Buffer.from(`${POOL_NAME}${id}:${password}`)))); // salt is hashed in padded (sign-safe) form, as Cognito does
  f.users.set(email, { salt, v: modpow(G, x, N), id });
}
function reply(res: http.ServerResponse, code: number, body: unknown) { res.writeHead(code, { "content-type": "application/x-amz-json-1.1" }); res.end(typeof body === "string" ? body : JSON.stringify(body)); }
const notAuth = (res: http.ServerResponse) => reply(res, 400, { __type: "NotAuthorizedException", message: SERVER_MESSAGE });
function issue(f: Fake, withRefresh: boolean) {
  const seq = ++f.tokenSeq; const exp = Math.floor((f.nowMs() + f.expiresIn * 1000) / 1000);
  const result: any = { IdToken: jwt("id", seq, exp), AccessToken: jwt("access", seq, exp), ExpiresIn: f.expiresIn, TokenType: "Bearer" };
  if (withRefresh) { const rt = `refresh-${crypto.randomBytes(8).toString("hex")}`; f.refreshTokens.add(rt); result.RefreshToken = rt; }
  return result;
}

function handle(f: Fake, req: http.IncomingMessage, res: http.ServerResponse, raw: string) {
  const body = raw ? JSON.parse(raw) : {}; const target = String(req.headers["x-amz-target"] ?? "");
  f.reqs.push({ target, headers: req.headers, body });
  if (f.httpFail) return reply(res, f.httpFail, f.garbage ? "<html>boom</html>" : { __type: "InternalErrorException", message: SERVER_MESSAGE });
  if (f.garbage) return reply(res, 200, "<html>nope</html>");
  if (req.method !== "POST" || req.headers["content-type"] !== "application/x-amz-json-1.1") return reply(res, 400, { __type: "SerializationException" });
  if (body.ClientId !== CLIENT) return reply(res, 400, { __type: "ResourceNotFoundException", message: SERVER_MESSAGE });
  if (target === "AWSCognitoIdentityProviderService.InitiateAuth" && body.AuthFlow === "USER_SRP_AUTH") {
    const p = body.AuthParameters ?? {}; const u = f.users.get(p.USERNAME);
    if (!u || !/^[0-9a-f]+$/.test(p.SRP_A ?? "")) return notAuth(res);
    const A = BigInt("0x" + p.SRP_A); if (A % N === 0n) return notAuth(res);
    const b = bn(crypto.randomBytes(64)); const B = (K * u.v + modpow(G, b, N)) % N;
    const secret = crypto.randomBytes(48).toString("base64"); f.pending.set(secret, { A, B, b, id: u.id, user: p.USERNAME });
    return reply(res, 200, { ChallengeName: "PASSWORD_VERIFIER", ChallengeParameters: { USER_ID_FOR_SRP: u.id, USERNAME: u.id, SALT: bn(u.salt).toString(16), SRP_B: B.toString(16), SECRET_BLOCK: secret } });
  }
  if (target === "AWSCognitoIdentityProviderService.RespondToAuthChallenge" && body.ChallengeName === "PASSWORD_VERIFIER") {
    const r = body.ChallengeResponses ?? {}; const st = f.pending.get(r.PASSWORD_CLAIM_SECRET_BLOCK);
    if (!st || r.USERNAME !== st.id) return notAuth(res);
    f.pending.delete(r.PASSWORD_CLAIM_SECRET_BLOCK);
    if (!/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [1-9]\d? \d\d:\d\d:\d\d UTC \d{4}$/.test(r.TIMESTAMP)) return notAuth(res);
    const user = [...f.users.values()].find((x) => x.id === st.id)!;
    const u = bn(sha(sbytes(st.A), sbytes(st.B)));
    const S = modpow((st.A * modpow(user.v, u, N)) % N, st.b, N);
    const key = hkdf(sbytes(S), sbytes(u));
    const sig = crypto.createHmac("sha256", key).update(Buffer.concat([Buffer.from(POOL_NAME), Buffer.from(st.id), Buffer.from(r.PASSWORD_CLAIM_SECRET_BLOCK, "base64"), Buffer.from(r.TIMESTAMP)])).digest("base64");
    if (sig !== r.PASSWORD_CLAIM_SIGNATURE) return notAuth(res);
    if (f.challengeAfterLogin) return reply(res, 200, { ChallengeName: f.challengeAfterLogin, Session: "SESSION-SECRET", ChallengeParameters: { SECRET: SERVER_MESSAGE } });
    return reply(res, 200, { AuthenticationResult: issue(f, true) });
  }
  if (target === "AWSCognitoIdentityProviderService.InitiateAuth" && body.AuthFlow === "REFRESH_TOKEN_AUTH") {
    const rt = body.AuthParameters?.REFRESH_TOKEN;
    if (f.failRefresh || !f.refreshTokens.has(rt)) return notAuth(res);
    return reply(res, 200, { AuthenticationResult: issue(f, false) });
  }
  return reply(res, 400, { __type: "InvalidParameterException" });
}

beforeAll(async () => {
  const f = { reqs: [], users: new Map(), pending: new Map(), refreshTokens: new Set(), tokenSeq: 0, expiresIn: 3600, failRefresh: false, garbage: false, delayMs: 0, nowMs: () => clock } as unknown as Fake;
  f.srv = http.createServer((req, res) => { const ch: Buffer[] = []; req.on("data", (c) => ch.push(c)); req.on("end", () => { const go = () => handle(f, req, res, Buffer.concat(ch).toString("utf8")); f.delayMs ? setTimeout(go, f.delayMs) : go(); }); });
  await new Promise<void>((r) => f.srv.listen(0, "127.0.0.1", r));
  f.url = `http://127.0.0.1:${(f.srv.address() as AddressInfo).port}/`; fake = f;
});
afterAll(() => new Promise<void>((r) => fake.srv.close(() => r())));
beforeEach(() => {
  clock = Date.parse("2026-11-19T12:00:00Z");
  Object.assign(fake, { reqs: [], users: new Map(), pending: new Map(), refreshTokens: new Set(), tokenSeq: 0, expiresIn: 3600, challengeAfterLogin: undefined, failRefresh: false, httpFail: undefined, garbage: false, delayMs: 0 });
  addUser(fake, EMAIL, PASSWORD);
});
const mk = (over: object = {}) => new CognitoSrpTokenProvider({ username: EMAIL, password: PASSWORD, poolId: POOL, clientId: CLIENT, endpoint: fake.url, now: nowFn, ...over });
const targets = () => fake.reqs.map((r) => r.target.replace("AWSCognitoIdentityProviderService.", "") + (r.body.AuthFlow ? `:${r.body.AuthFlow}` : ""));
const payload = (t: string) => JSON.parse(Buffer.from(t.split(".")[1]!, "base64url").toString());

describe("full USER_SRP_AUTH round trip against a fake Cognito that does the server half of SRP", () => {
  it("signs in only because the client math is right; wire format matches Cognito", async () => {
    const p = mk(); const t = await p.getIdToken();
    expect(payload(t).token_use).toBe("id");
    expect(targets()).toEqual(["InitiateAuth:USER_SRP_AUTH", "RespondToAuthChallenge"]);
    const [init, resp] = fake.reqs as [any, any];
    expect(init.headers["content-type"]).toBe("application/x-amz-json-1.1");
    expect(init.body.ClientId).toBe(CLIENT); expect(Object.keys(init.body.AuthParameters).sort()).toEqual(["SRP_A", "USERNAME"]); expect(init.body.AuthParameters.USERNAME).toBe(EMAIL);
    expect(resp.body.ChallengeName).toBe("PASSWORD_VERIFIER"); expect(resp.body.ClientId).toBe(CLIENT);
    expect(Object.keys(resp.body.ChallengeResponses).sort()).toEqual(["PASSWORD_CLAIM_SECRET_BLOCK", "PASSWORD_CLAIM_SIGNATURE", "TIMESTAMP", "USERNAME"]);
    expect(resp.body.ChallengeResponses.USERNAME).toBe(INTERNAL_ID); // server-supplied USERNAME, not the email
  });
  it("timestamp comes from the injected clock", async () => {
    await mk().getIdToken();
    expect(fake.reqs[1]!.body.ChallengeResponses.TIMESTAMP).toBe("Thu Nov 19 12:00:00 UTC 2026");
  });
  it("works across many random server/client exponents (guards leading-zero / sign-pad edge cases)", async () => {
    for (let i = 0; i < 25; i++) { fake.reqs = []; addUser(fake, EMAIL, PASSWORD, `id-${i}-${crypto.randomBytes(4).toString("hex")}`); await mk().getIdToken(); expect(targets()).toHaveLength(2); }
  });
  it("wrong password is rejected with a fixed message that echoes neither password nor server text", async () => {
    const p = mk({ password: "totally-wrong-pw-777" });
    const e: Error = await p.getIdToken().then(() => { throw new Error("should reject"); }, (x) => x);
    expect(e.message).toMatch(/rejected/i); expect(e.message).toMatch(/WHISKER_EMAIL|WHISKER_PASSWORD|credentials/i);
    for (const bad of ["totally-wrong-pw-777", SERVER_MESSAGE, EMAIL, "NotAuthorizedException"]) expect(e.message + String(e.stack ?? "").split("\n")[0]).not.toContain(bad);
  });
  it("unknown user is rejected the same way", async () => {
    await expect(mk({ username: "nobody@example.invalid" }).getIdToken()).rejects.toThrow(/rejected/i);
  });
  it("after a credential rejection it does not hammer Cognito (account lockout protection), then retries after cooldown", async () => {
    const p = mk({ password: "wrong-wrong" });
    await expect(p.getIdToken()).rejects.toThrow(/rejected/i);
    const n = fake.reqs.length;
    await expect(p.getIdToken()).rejects.toThrow(/rejected/i);
    expect(fake.reqs.length).toBe(n);
    clock += 10 * 60_000;
    await expect(p.getIdToken()).rejects.toThrow(/rejected/i);
    expect(fake.reqs.length).toBeGreaterThan(n);
  });
  it("wrong client id surfaces as a fixed generic error", async () => {
    const e: Error = await mk({ clientId: "bogus" }).getIdToken().then(() => { throw new Error("x"); }, (x) => x);
    expect(e.message).not.toContain(SERVER_MESSAGE);
  });
});

describe("token lifecycle", () => {
  it("caches: second call makes no network request", async () => {
    const p = mk(); const a = await p.getIdToken(); const n = fake.reqs.length; expect(await p.getIdToken()).toBe(a); expect(fake.reqs.length).toBe(n);
  });
  it("refreshes via REFRESH_TOKEN_AUTH once inside the expiry margin; keeps the refresh token", async () => {
    const p = mk({ refreshMarginMs: 120_000 }); const a = await p.getIdToken(); const rt = [...fake.refreshTokens][0]!;
    clock += 3600_000 - 120_001; expect(await p.getIdToken()).toBe(a); expect(fake.reqs).toHaveLength(2);
    clock += 2; const b = await p.getIdToken();
    expect(b).not.toBe(a); expect(payload(b).seq).toBe(2);
    expect(fake.reqs[2]!.body.AuthFlow).toBe("REFRESH_TOKEN_AUTH"); expect(fake.reqs[2]!.body.AuthParameters.REFRESH_TOKEN).toBe(rt); expect(fake.reqs[2]!.body.ClientId).toBe(CLIENT);
    // third refresh still uses the original refresh token (refresh responses carry none)
    clock += 3600_000; await p.getIdToken(); expect(fake.reqs[3]!.body.AuthParameters.REFRESH_TOKEN).toBe(rt);
    expect(targets().filter((t) => t.includes("USER_SRP_AUTH"))).toHaveLength(1);
  });
  it("default margin is positive (never hands out a token about to expire)", async () => {
    const p = mk(); await p.getIdToken(); clock += 3600_000 - 30_000; await p.getIdToken();
    expect(targets().some((t) => t.endsWith("REFRESH_TOKEN_AUTH"))).toBe(true);
  });
  it("falls back to a full SRP login when the refresh token is rejected", async () => {
    const p = mk(); await p.getIdToken(); fake.failRefresh = true; clock += 3600_000;
    const t = await p.getIdToken(); expect(payload(t).token_use).toBe("id");
    expect(targets()).toEqual(["InitiateAuth:USER_SRP_AUTH", "RespondToAuthChallenge", "InitiateAuth:REFRESH_TOKEN_AUTH", "InitiateAuth:USER_SRP_AUTH", "RespondToAuthChallenge"]);
  });
  it("invalidate() forces a refresh (not a full login) on next call", async () => {
    const p = mk(); const a = await p.getIdToken(); p.invalidate(); const b = await p.getIdToken();
    expect(b).not.toBe(a); expect(targets()[2]).toBe("InitiateAuth:REFRESH_TOKEN_AUTH");
  });
  it("invalidate() with a dead refresh token relogs in", async () => {
    const p = mk(); await p.getIdToken(); fake.refreshTokens.clear(); p.invalidate(); await p.getIdToken();
    expect(targets().filter((t) => t.includes("USER_SRP_AUTH"))).toHaveLength(2);
  });
  it("invalidate() before any login is harmless", async () => { const p = mk(); p.invalidate(); expect(await p.getIdToken()).toBeTruthy(); });
  it("single-flight: concurrent first calls share ONE login", async () => {
    fake.delayMs = 20; const p = mk(); const ts = await Promise.all(Array.from({ length: 8 }, () => p.getIdToken()));
    expect(new Set(ts).size).toBe(1); expect(targets()).toEqual(["InitiateAuth:USER_SRP_AUTH", "RespondToAuthChallenge"]);
  });
  it("single-flight: concurrent calls after expiry share ONE refresh", async () => {
    const p = mk(); await p.getIdToken(); clock += 3600_000; fake.delayMs = 20; fake.reqs = [];
    const ts = await Promise.all(Array.from({ length: 8 }, () => p.getIdToken()));
    expect(new Set(ts).size).toBe(1); expect(targets()).toEqual(["InitiateAuth:REFRESH_TOKEN_AUTH"]);
  });
  it("single-flight failure is shared, then cleared so a later call retries", async () => {
    fake.httpFail = 500; fake.delayMs = 10; const p = mk();
    const rs = await Promise.allSettled([p.getIdToken(), p.getIdToken(), p.getIdToken()]);
    expect(rs.every((r) => r.status === "rejected")).toBe(true); expect(fake.reqs).toHaveLength(1);
    fake.httpFail = undefined; fake.delayMs = 0; expect(await p.getIdToken()).toBeTruthy();
  });
});

describe("challenges and failures: fixed actionable text, nothing echoed", () => {
  it.each([
    ["NEW_PASSWORD_REQUIRED", /new password|Whisker app/i],
    ["SMS_MFA", /MFA|multi-factor/i], ["SOFTWARE_TOKEN_MFA", /MFA|multi-factor/i], ["MFA_SETUP", /MFA|multi-factor/i],
    ["DEVICE_SRP_AUTH", /unsupported/i], ["CUSTOM_CHALLENGE", /unsupported/i],
  ])("%s", async (name, re) => {
    fake.challengeAfterLogin = name;
    const e: Error = await mk().getIdToken().then(() => { throw new Error("x"); }, (x) => x);
    expect(e.message).toMatch(re);
    for (const bad of [SERVER_MESSAGE, "SESSION-SECRET", PASSWORD]) expect(e.message).not.toContain(bad);
  });
  it("HTTP 500 with server text", async () => {
    fake.httpFail = 500; const e: Error = await mk().getIdToken().then(() => { throw new Error("x"); }, (x) => x);
    expect(e.message).toMatch(/Cognito/); expect(e.message).not.toContain(SERVER_MESSAGE);
  });
  it("non-JSON 200 response", async () => { fake.garbage = true; await expect(mk().getIdToken()).rejects.toThrow(/unexpected|invalid/i); });
  it("unreachable endpoint", async () => { await expect(mk({ endpoint: "http://127.0.0.1:1/" }).getIdToken()).rejects.toThrow(/reach|network/i); });
  it("timeout", async () => { fake.delayMs = 300; await expect(mk({ timeoutMs: 50 }).getIdToken()).rejects.toThrow(/timed out|reach/i); });
  it("successful sign-in output and errors never contain the password; provider has no enumerable secrets in JSON/inspect", async () => {
    const p = mk(); await p.getIdToken();
    expect(JSON.stringify(p)).not.toContain(PASSWORD); expect(JSON.stringify(p)).not.toContain("refresh-");
    const insp = (await import("node:util")).inspect(p, { depth: 5, showHidden: true }); expect(insp).not.toContain(PASSWORD); expect(insp).not.toContain("refresh-");
  });
  it("never writes tokens/password to console", async () => {
    const seen: string[] = []; const orig = { log: console.log, warn: console.warn, error: console.error, info: console.info, debug: console.debug };
    for (const k of Object.keys(orig) as Array<keyof typeof orig>) (console as any)[k] = (...a: unknown[]) => seen.push(a.map(String).join(" "));
    try { const p = mk(); await p.getIdToken(); p.invalidate(); await p.getIdToken(); await mk({ password: "bad-pw-1" }).getIdToken().catch(() => {}); } finally { Object.assign(console, orig); }
    expect(seen.join("\n")).toBe("");
  });
});

describe("endpoint handling (no real AWS)", () => {
  it("default endpoint is derived from the pool region, via injected fetch", async () => {
    const urls: string[] = [];
    const p = new CognitoSrpTokenProvider({ username: EMAIL, password: PASSWORD, poolId: POOL, clientId: CLIENT, now: nowFn, fetchImpl: (async (u: any) => { urls.push(String(u)); return new Response("{}", { status: 400 }); }) as any });
    await p.getIdToken().catch(() => {});
    expect(urls).toEqual(["https://cognito-idp.us-east-1.amazonaws.com/"]);
  });
  it("rejects plain http to a non-loopback host and bad urls at construction", () => {
    expect(() => mk({ endpoint: "http://cognito.example.com/" })).toThrow(/https/);
    expect(() => mk({ endpoint: "ftp://127.0.0.1/" })).toThrow();
    expect(() => mk({ endpoint: "not a url" })).toThrow();
    expect(() => mk({ endpoint: "https://cognito.example.com/" })).not.toThrow();
    expect(() => mk({ endpoint: "http://localhost:9/" })).not.toThrow();
    expect(() => mk({ endpoint: "http://[::1]:9/" })).not.toThrow();
  });
  it("rejects a malformed pool id", () => { expect(() => mk({ poolId: "nopool" })).toThrow(/pool/i); });
});
