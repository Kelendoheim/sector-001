import type { Adapter, Reading } from "@sector-001/core";

/**
 * Litter-Robot 4 (Whisker cloud). BEST-EFFORT and UNOFFICIAL: Whisker publishes no public API. The shapes below
 * follow the open-source pylitterbot (v2025.8.0): GraphQL at https://lr4.iothings.site/graphql, queries
 * getLitterRobot4ByUser(userId) and getLitterRobot4Activity(serial). It can break whenever Whisker changes the service.
 *
 * Strictly read-only: only GraphQL `query` documents are sent. Emits six numbers/strings per robot and nothing
 * identifying: never the pet name, weight, serial, user id or account email.
 *
 * KNOWN GAP (honest): the AUTH HALF IS NOT IMPLEMENTED. Whisker logs in through AWS Cognito USER_SRP_AUTH
 * (pycognito/warrant), with a pool id and client id embedded in pylitterbot. Faithfully reimplementing SRP-6a
 * with Cognito's HKDF/HMAC variant, token refresh and device handling was judged too heavy and too easy to
 * get subtly wrong without a live account to test against. So this adapter takes a `TokenProvider` that returns a
 * valid Cognito ID token; the shipped default (`NotImplementedTokenProvider`) throws an actionable error.
 * The polling side is tested against a fake local server only; it has NOT been run against the real service.
 * To close the gap, implement `TokenProvider` (e.g. SRP via amazon-cognito-identity-js) and pass it in the registry.
 */
export interface TokenProvider {
  /** A currently valid Cognito ID token (JWT) for the Whisker account. */
  getIdToken(): Promise<string>;
  /** Called when the API rejects the token, so the provider can drop its cache. */
  invalidate?(): void;
}

export class NotImplementedTokenProvider implements TokenProvider {
  async getIdToken(): Promise<string> {
    throw new Error("Litter-Robot auth is not implemented yet: Whisker login uses Cognito SRP, which this project has not reimplemented. Supply a TokenProvider (see the header of adapters/litterrobot.ts and docs/litterrobot.md); credentials in WHISKER_EMAIL/WHISKER_PASSWORD are read but not yet used to sign in");
  }
}

export const LR4_DEFAULT_URL = "https://lr4.iothings.site/graphql";

export interface LitterRobotOptions {
  id: string; tokens: TokenProvider;
  /** GraphQL endpoint. Injectable so tests use a fake local server. */
  baseUrl?: string;
  /** Never poll the cloud more often than this; in between, the last result is re-served. Default 60s. */
  minIntervalMs?: number;
  timeoutMs?: number; now?: () => number;
  /** Accepted but never emitted or sent anywhere; kept so config validation can mention it. */
  email?: string;
}

const ROBOT_QUERY = `query GetLR4($userId: String!) { getLitterRobot4ByUser(userId: $userId) {
  serial isOnline unitPowerStatus displayCode robotStatus robotCycleState isDFIFull DFILevelPercent litterLevelPercentage odometerCleanCycles } }`;
const ACTIVITY_QUERY = `query GetLR4Activity($serial: String!, $startTimestamp: String, $limit: Int, $consumer: String) {
  getLitterRobot4Activity(serial: $serial, startTimestamp: $startTimestamp, limit: $limit, consumer: $consumer) { timestamp value } }`;

interface Robot {
  serial?: string; isOnline?: boolean; unitPowerStatus?: string; displayCode?: string; robotStatus?: string; robotCycleState?: string;
  isDFIFull?: boolean; DFILevelPercent?: number; litterLevelPercentage?: number; odometerCleanCycles?: number;
}

const ROBOT_STATUS: Record<string, string> = {
  ROBOT_BONNET: "bonnet_removed", ROBOT_CAT_DETECT: "cat_detected", ROBOT_CAT_DETECT_DELAY: "cat_sensor_timing", ROBOT_CLEAN: "cleaning",
  ROBOT_EMPTY: "empty_cycle", ROBOT_FIND_DUMP: "cleaning", ROBOT_IDLE: "ready", ROBOT_POWER_DOWN: "powering_down", ROBOT_POWER_OFF: "off", ROBOT_POWER_UP: "powering_up",
};
const FAULT_CODES: Record<string, string> = {
  DC_CAT_DETECT_30M: "cat_sensor_fault", DC_MTR_FAULT_OT_AMP: "over_torque_fault", DC_MTR_FAULT_OT_SLP: "over_torque_fault", DC_MTR_FAULT_PINCH: "pinch_detect",
};
const CYCLE_STATE: Record<string, string> = { CYCLE_STATE_CAT_DETECT: "cat_sensor_interrupted", CYCLE_STATE_PAUSE: "paused" };

/** Same precedence as pylitterbot's LitterRobot4.status. */
export function robotStatus(r: Robot): string {
  if (r.isOnline !== true) return "offline";
  if (r.unitPowerStatus !== "ON") return "off";
  const fault = FAULT_CODES[r.displayCode ?? ""]; if (fault) return fault;
  const cyc = CYCLE_STATE[r.robotCycleState ?? ""]; if (cyc) return cyc;
  const s = ROBOT_STATUS[r.robotStatus ?? ""] ?? "unknown";
  if (s === "ready") { if (r.displayCode === "DC_CAT_DETECT") return "cat_detected"; if (r.isDFIFull) return "drawer_full"; }
  return s;
}

const parseTs = (s: string): number | undefined => {
  const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : s.replace(" ", "T") + "Z");
  return Number.isFinite(t) ? t : undefined;
};
const fmtTs = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");

function userIdFromToken(token: string): string {
  try {
    const mid = (JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as { mid?: unknown }).mid;
    if (typeof mid === "string" && mid) return mid;
  } catch { /* fall through */ }
  throw new Error("Litter-Robot login token has no user id (mid) claim; it does not look like a Whisker ID token");
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export class LitterRobotAdapter implements Adapter {
  readonly kind = "litterrobot";
  readonly id: string;
  private readonly url: URL;
  private readonly now: () => number;
  private readonly minIntervalMs: number;
  private readonly timeoutMs: number;
  private last: { at: number; readings: Reading[] } | undefined;
  private backoffUntil = 0;

  constructor(private readonly o: LitterRobotOptions) {
    this.id = o.id;
    this.url = new URL(o.baseUrl ?? LR4_DEFAULT_URL);
    if (this.url.protocol !== "https:" && !(this.url.protocol === "http:" && LOOPBACK.has(this.url.hostname)))
      throw new Error("Litter-Robot baseUrl must use https; the login token is never sent over plain http (loopback test servers excepted)");
    this.now = o.now ?? Date.now; this.minIntervalMs = o.minIntervalMs ?? 60_000; this.timeoutMs = o.timeoutMs ?? 10_000;
  }

  private async gql<T>(token: string, query: string, variables: Record<string, unknown>): Promise<T> {
    let res: Response;
    try {
      res = await fetch(this.url, {
        method: "POST", signal: AbortSignal.timeout(this.timeoutMs),
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json", "user-agent": "sector-001-readonly" },
        body: JSON.stringify({ query, variables }),
      });
    } catch (e) {
      throw new Error(`Litter-Robot cloud unreachable (${(e as { cause?: { code?: string } }).cause?.code ?? (e as Error).name})`, { cause: e });
    }
    if (res.status === 401 || res.status === 403) { this.o.tokens.invalidate?.(); throw new Error("Litter-Robot cloud rejected the login token (expired or wrong account); sign-in will be retried"); }
    if (res.status === 429) {
      const ra = Number(res.headers.get("retry-after"));
      this.backoffUntil = this.now() + (Number.isFinite(ra) && ra > 0 ? Math.min(ra, 3600) : 300) * 1000;
      throw new Error("Litter-Robot cloud rate limit hit (HTTP 429); backing off");
    }
    if (res.status !== 200) throw new Error(`Litter-Robot cloud returned HTTP ${res.status}`);
    let body: { data?: T; errors?: unknown[] };
    try { body = (await res.json()) as typeof body; } catch { throw new Error("Litter-Robot cloud returned invalid JSON (the unofficial API may have changed)"); }
    if (body.errors?.length || !body.data) throw new Error("Litter-Robot cloud returned a GraphQL error (the unofficial API may have changed)");
    return body.data;
  }

  async poll(): Promise<Reading[]> {
    const t = this.now();
    if (t < this.backoffUntil) throw new Error(`Litter-Robot adapter is backing off for ${Math.ceil((this.backoffUntil - t) / 1000)}s after a rate limit`);
    if (this.last && t - this.last.at < this.minIntervalMs) return this.last.readings.map((r) => ({ ...r, at: t }));

    const token = await this.o.tokens.getIdToken();
    const data = await this.gql<{ getLitterRobot4ByUser?: Robot[] }>(token, ROBOT_QUERY, { userId: userIdFromToken(token) });
    const robot = data.getLitterRobot4ByUser?.[0];
    if (!robot) throw new Error("this Whisker account has no Litter-Robot 4 (only LR4 is supported)");

    const out: Reading[] = [];
    const push = (metric: string, value: number | string | boolean, unit?: string) =>
      out.push({ source: this.id, metric: `litterrobot.${metric}`, value, ...(unit ? { unit } : {}), at: t });
    const online = robot.isOnline === true;
    push("online", online);
    push("status", robotStatus(robot));
    if (online) {
      if (typeof robot.DFILevelPercent === "number") push("waste_pct", Math.round(robot.DFILevelPercent), "%");
      if (typeof robot.litterLevelPercentage === "number") push("litter_pct", Math.round(robot.litterLevelPercentage * 100), "%");
      if (typeof robot.odometerCleanCycles === "number") push("cycles_since_empty", robot.odometerCleanCycles);
      if (robot.serial) {
        // Best effort: a failed activity query must not hide the main status.
        const acts = await this.gql<{ getLitterRobot4Activity?: Array<{ timestamp?: string; value?: string }> }>(
          token, ACTIVITY_QUERY, { serial: robot.serial, limit: 100, consumer: "app", startTimestamp: fmtTs(t - 7 * 86400_000) }).catch(() => undefined);
        const times = (acts?.getLitterRobot4Activity ?? []).filter((a) => a.value === "robotCycleStatusIdle" && a.timestamp)
          .map((a) => parseTs(a.timestamp!)).filter((x): x is number => x !== undefined);
        if (times.length) push("last_clean_age_s", Math.max(0, Math.round((t - Math.max(...times)) / 1000)), "s");
      }
    }
    this.last = { at: t, readings: out };
    return out;
  }
}
