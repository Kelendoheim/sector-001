import crypto from "node:crypto";
import type { TokenProvider } from "./litterrobot.js";

/**
 * AWS Cognito USER_SRP_AUTH sign-in (SRP-6a as Cognito defines it), using only node:crypto + BigInt.
 * Follows amazon-cognito-identity-js (AuthenticationHelper.js) and pycognito (aws_srp.py):
 *  - group: the 3072-bit RFC 5054 group, g = 2, k = SHA256(pad(N) | pad(g))
 *  - x = SHA256(pad(salt) | SHA256(poolName ":" ... = poolName + userIdForSrp + ":" + password)), u = SHA256(pad(A) | pad(B))
 *  - key = first 16 bytes of HKDF-SHA256(ikm = pad(S), salt = pad(u), info = "Caldera Derived Key" | 0x01)
 *  - signature = base64(HMAC-SHA256(key, poolName | userIdForSrp | secretBlock | timestamp)), timestamp "EEE MMM d HH:mm:ss UTC yyyy"
 * "pad" = minimal big-endian bytes with a leading 0x00 when the top bit is set (two's-complement hex padding).
 * Verified offline only (see test/cognito-srp.test.ts); NOT yet exercised against the real Whisker pool.
 *
 * Secrets hygiene: password and tokens live in #private fields (invisible to JSON/inspect), are never logged, and every
 * error is a FIXED string: server messages, usernames and tokens are never echoed.
 */
/** Loose shape of a Cognito JSON response; every field is validated before use. */
type CognitoJson = { AuthenticationResult?: Record<string, unknown>; ChallengeName?: string; ChallengeParameters?: Record<string, string>; [k: string]: unknown };

export const SRP_N_HEX =
  "FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74020BBEA63B139B22514A08798E3404DD" +
  "EF9519B3CD3A431B302B0A6DF25F14374FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7ED" +
  "EE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF0598DA48361C55D39A69163FA8FD24CF5F" +
  "83655D23DCA3AD961C62F356208552BB9ED529077096966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3B" +
  "E39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF6955817183995497CEA956AE515D2261898FA0510" +
  "15728E5A8AAAC42DAD33170D04507A33A85521ABDF1CBA64ECFB850458DBEF0A8AEA71575D060C7DB3970F85A6E1E4C7" +
  "ABF5AE8CDB0933D71E8C94E04A25619DCEE3D2261AD2EE6BF12FFA06D98A0864D87602733EC86A64521F2B18177B200C" +
  "BBE117577A615D6C770988C0BAD946E208E24FA074E5AB3143DB5BFCE0FD108E4B82D120A93AD2CAFFFFFFFFFFFFFFFF";

const N = BigInt("0x" + SRP_N_HEX);
const G = 2n;
const sha256 = (...parts: Buffer[]) => crypto.createHash("sha256").update(Buffer.concat(parts)).digest();
const toBig = (b: Buffer) => (b.length ? BigInt("0x" + b.toString("hex")) : 0n);
const mod = (a: bigint, m: bigint) => ((a % m) + m) % m;

function modPow(base: bigint, exp: bigint, m: bigint): bigint {
  let r = 1n; let b = mod(base, m); let e = exp;
  while (e > 0n) { if (e & 1n) r = (r * b) % m; b = (b * b) % m; e >>= 1n; }
  return r;
}
/** Minimal big-endian bytes, 0x00-prefixed when the top bit is set (matches pad_hex / padHex). */
function padBytes(n: bigint): Buffer {
  let h = n.toString(16); if (h.length % 2) h = "0" + h;
  const b = Buffer.from(h, "hex");
  return b[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), b]) : b;
}
function padHexString(hex: string): Buffer {
  if (!/^[0-9a-fA-F]+$/.test(hex)) throw new Error("Cognito SRP: malformed hex value in server challenge");
  return padBytes(BigInt("0x" + hex));
}
const K = toBig(sha256(padBytes(N), padBytes(G)));
const INFO = Buffer.concat([Buffer.from("Caldera Derived Key", "utf8"), Buffer.from([1])]);

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const p2 = (n: number) => String(n).padStart(2, "0");
/** "EEE MMM d HH:mm:ss UTC yyyy": English names, day NOT zero padded (as amazon-cognito-identity-js / pycognito). */
export function cognitoTimestamp(d: Date): string {
  return `${DAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())} UTC ${d.getUTCFullYear()}`;
}

export interface ClaimInput { userIdForSrp: string; password: string; saltHex: string; srpBHex: string; secretBlockB64: string; now: Date }
export interface PasswordClaim { TIMESTAMP: string; PASSWORD_CLAIM_SECRET_BLOCK: string; PASSWORD_CLAIM_SIGNATURE: string }

/** One SRP exchange: holds the ephemeral secret `a`. `smallA` is injectable for deterministic test vectors only. */
export class SrpSession {
  readonly #a: bigint; readonly #A: bigint; readonly #poolName: string;
  constructor(poolId: string, smallA?: bigint) {
    this.#poolName = poolId.split("_")[1] ?? "";
    this.#a = smallA ?? mod(toBig(crypto.randomBytes(128)), N);
    this.#A = modPow(G, this.#a, N);
    if (this.#A % N === 0n) throw new Error("Cognito SRP: safety check for A failed");
  }
  get srpAHex(): string { return this.#A.toString(16); }

  claim(i: ClaimInput): PasswordClaim {
    const B = BigInt("0x" + (/^[0-9a-fA-F]+$/.test(i.srpBHex) ? i.srpBHex : "x"));
    if (B % N === 0n) throw new Error("Cognito SRP: server value B failed the safety check");
    const u = toBig(sha256(padBytes(this.#A), padBytes(B)));
    if (u === 0n) throw new Error("Cognito SRP: u is zero");
    const x = toBig(sha256(padHexString(i.saltHex), sha256(Buffer.from(`${this.#poolName}${i.userIdForSrp}:${i.password}`, "utf8"))));
    const gx = modPow(G, x, N);
    const S = modPow(mod(B - K * gx, N), this.#a + u * x, N);
    const prk = crypto.createHmac("sha256", padBytes(u)).update(padBytes(S)).digest();
    const key = crypto.createHmac("sha256", prk).update(INFO).digest().subarray(0, 16);
    const timestamp = cognitoTimestamp(i.now);
    const secretBlock = Buffer.from(i.secretBlockB64, "base64");
    const sig = crypto.createHmac("sha256", key)
      .update(Buffer.concat([Buffer.from(this.#poolName, "utf8"), Buffer.from(i.userIdForSrp, "utf8"), secretBlock, Buffer.from(timestamp, "utf8")]))
      .digest("base64");
    return { TIMESTAMP: timestamp, PASSWORD_CLAIM_SECRET_BLOCK: i.secretBlockB64, PASSWORD_CLAIM_SIGNATURE: sig };
  }
}

export interface CognitoSrpOptions {
  username: string; password: string;
  /** e.g. "us-east-1_xxxxxxxxx"; the region is the part before "_". */
  poolId: string; clientId: string;
  /** Override for tests. https only, except loopback http. Default https://cognito-idp.<region>.amazonaws.com/ */
  endpoint?: string;
  now?: () => number; timeoutMs?: number;
  /** Refresh this long before the ID token expires. Default 120 s. */
  refreshMarginMs?: number;
  /** After Cognito rejects the credentials, do not retry for this long (avoids account lockout). Default 5 min. */
  credentialRetryCooldownMs?: number;
  fetchImpl?: typeof fetch;
}

const TARGET = "AWSCognitoIdentityProviderService.";
const isLoopback = (h: string) => h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h === "::1";
/** Thrown internally for "Cognito said the credentials/refresh token are not authorised". */
class NotAuthorized extends Error {}

const MSG = {
  rejected: "Litter-Robot sign-in was rejected by Cognito: check WHISKER_EMAIL and WHISKER_PASSWORD (wrong credentials, or the account is disabled/unconfirmed). Retries are paused for a few minutes to avoid locking the account",
  newPassword: "Litter-Robot sign-in needs a new password: open the Whisker app (or the Whisker website) and set a new password, then update WHISKER_PASSWORD",
  mfa: "Litter-Robot sign-in requires MFA (multi-factor authentication), which this adapter cannot answer: disable MFA on the Whisker account or use an account without it",
  unsupported: "Litter-Robot sign-in returned an unsupported Cognito challenge: sign in once with the Whisker app to complete any pending account step, then restart",
  reset: "Litter-Robot account requires a password reset: reset the password in the Whisker app, then update WHISKER_PASSWORD",
  http: "Litter-Robot sign-in failed: Cognito returned an error response",
  bad: "Litter-Robot sign-in failed: unexpected response from Cognito",
  net: "Litter-Robot sign-in failed: could not reach Cognito (network error)",
  timeout: "Litter-Robot sign-in failed: Cognito request timed out",
};

export class CognitoSrpTokenProvider implements TokenProvider {
  readonly #o: Required<Pick<CognitoSrpOptions, "username" | "password" | "poolId" | "clientId">> & { endpoint: string; now: () => number; timeoutMs: number; margin: number; cooldown: number; fetch: typeof fetch };
  #id?: string; #refresh?: string; #expiresAt = 0;
  #inflight?: Promise<string>;
  #rejectedUntil = 0;

  constructor(o: CognitoSrpOptions) {
    if (!/^[a-z]{2}(-[a-z]+)+-\d_[A-Za-z0-9]+$/.test(o.poolId)) throw new Error("Cognito pool id must look like <region>_<id>, e.g. us-east-1_AbCdEfGhI");
    const region = o.poolId.split("_")[0]!;
    const endpoint = o.endpoint ?? `https://cognito-idp.${region}.amazonaws.com/`;
    let u: URL; try { u = new URL(endpoint); } catch { throw new Error("Cognito endpoint is not a valid URL"); }
    if (!(u.protocol === "https:" || (u.protocol === "http:" && isLoopback(u.hostname)))) throw new Error("Cognito endpoint must be https (http is only allowed on loopback, for tests)");
    this.#o = {
      username: o.username, password: o.password, poolId: o.poolId, clientId: o.clientId, endpoint: u.toString(), now: o.now ?? Date.now,
      timeoutMs: o.timeoutMs ?? 15_000, margin: o.refreshMarginMs ?? 120_000, cooldown: o.credentialRetryCooldownMs ?? 300_000, fetch: o.fetchImpl ?? fetch,
    };
  }

  getIdToken(): Promise<string> {
    if (this.#id && this.#o.now() < this.#expiresAt - this.#o.margin) return Promise.resolve(this.#id);
    // Single flight: concurrent callers share one refresh/login; the slot is cleared on settle so a failure is retried later.
    this.#inflight ??= this.#renew().finally(() => { this.#inflight = undefined; });
    return this.#inflight;
  }

  /** The API rejected the token: keep the refresh token, force the next call to refresh (or log in again if that fails). */
  invalidate(): void { this.#expiresAt = 0; }

  async #renew(): Promise<string> {
    if (this.#refresh) {
      try { return await this.#refreshTokens(this.#refresh); }
      catch (e) { if (!(e instanceof NotAuthorized)) throw e; this.#refresh = undefined; }
    }
    if (this.#o.now() < this.#rejectedUntil) throw new Error(MSG.rejected);
    try { return await this.#login(); }
    catch (e) {
      // eslint-disable-next-line preserve-caught-error -- fixed text only: the original error may echo server text or credentials
    if (e instanceof NotAuthorized) { this.#rejectedUntil = this.#o.now() + this.#o.cooldown; throw new Error(MSG.rejected); }
      throw e;
    }
  }

  async #call(target: string, body: Record<string, unknown>): Promise<CognitoJson> {
    let res: Response; let text: string;
    try {
      res = await this.#o.fetch(this.#o.endpoint, {
        method: "POST", redirect: "error",
        headers: { "content-type": "application/x-amz-json-1.1", "x-amz-target": TARGET + target },
        body: JSON.stringify({ ...body, ClientId: this.#o.clientId }),
        signal: AbortSignal.timeout(this.#o.timeoutMs),
      });
      text = await res.text();
    } catch (e) {
      const n = (e as { name?: string })?.name;
      // eslint-disable-next-line preserve-caught-error -- fixed text only: the original error may echo URLs or secrets
      throw new Error(n === "TimeoutError" || n === "AbortError" ? MSG.timeout : MSG.net);
    }
    let json: CognitoJson;
    try { json = JSON.parse(text); } catch { throw new Error(res.ok ? MSG.bad : MSG.http); }
    if (!res.ok) {
      const type = String(json?.__type ?? "").split("#").pop();
      if (type === "NotAuthorizedException" || type === "UserNotFoundException") throw new NotAuthorized();
      if (type === "PasswordResetRequiredException") throw new Error(MSG.reset);
      throw new Error(MSG.http);
    }
    if (!json || typeof json !== "object") throw new Error(MSG.bad);
    return json;
  }

  #store(r: CognitoJson, keepRefresh?: string): string {
    const id = r?.IdToken; const ttl = Number(r?.ExpiresIn);
    if (typeof id !== "string" || !id || !Number.isFinite(ttl) || ttl <= 0) throw new Error(MSG.bad);
    this.#id = id; this.#expiresAt = this.#o.now() + ttl * 1000;
    this.#refresh = typeof r.RefreshToken === "string" && r.RefreshToken ? r.RefreshToken : keepRefresh;
    return id;
  }

  async #refreshTokens(rt: string): Promise<string> {
    const j = await this.#call("InitiateAuth", { AuthFlow: "REFRESH_TOKEN_AUTH", AuthParameters: { REFRESH_TOKEN: rt } });
    if (!j.AuthenticationResult) throw new Error(MSG.bad);
    return this.#store(j.AuthenticationResult, rt);
  }

  async #login(): Promise<string> {
    const srp = new SrpSession(this.#o.poolId);
    const init = await this.#call("InitiateAuth", { AuthFlow: "USER_SRP_AUTH", AuthParameters: { USERNAME: this.#o.username, SRP_A: srp.srpAHex } });
    if (init.ChallengeName !== "PASSWORD_VERIFIER") throw new Error(this.#challengeError(init.ChallengeName));
    const p = init.ChallengeParameters ?? {};
    for (const k of ["USER_ID_FOR_SRP", "SALT", "SRP_B", "SECRET_BLOCK"]) if (typeof p[k] !== "string" || !p[k]) throw new Error(MSG.bad);
    const [uid, salt, srpB, block] = [p.USER_ID_FOR_SRP!, p.SALT!, p.SRP_B!, p.SECRET_BLOCK!];
    let claim: PasswordClaim;
    try { claim = srp.claim({ userIdForSrp: uid, password: this.#o.password, saltHex: salt, srpBHex: srpB, secretBlockB64: block, now: new Date(this.#o.now()) }); }
    catch { throw new Error(MSG.bad); }
    const done = await this.#call("RespondToAuthChallenge", {
      ChallengeName: "PASSWORD_VERIFIER",
      ChallengeResponses: { USERNAME: typeof p.USERNAME === "string" && p.USERNAME ? p.USERNAME : this.#o.username, ...claim },
    });
    if (done.ChallengeName) throw new Error(this.#challengeError(done.ChallengeName));
    if (!done.AuthenticationResult) throw new Error(MSG.bad);
    return this.#store(done.AuthenticationResult);
  }

  #challengeError(name: unknown): string {
    switch (name) {
      case "NEW_PASSWORD_REQUIRED": return MSG.newPassword;
      case "SMS_MFA": case "SOFTWARE_TOKEN_MFA": case "MFA_SETUP": case "SELECT_MFA_TYPE": case "EMAIL_OTP": return MSG.mfa;
      default: return MSG.unsupported;
    }
  }
}
