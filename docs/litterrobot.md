# Litter-Robot 4 adapter (best-effort, unofficial)

Whisker publishes no public API. This adapter follows the open-source [pylitterbot](https://github.com/natekspencer/pylitterbot)
(v2025.8.0): GraphQL `POST https://lr4.iothings.site/graphql`, queries `getLitterRobot4ByUser(userId)` and
`getLitterRobot4Activity(serial)`. It can break at any time. It sits behind the circuit breaker (opens after 2 failures,
5 min cooldown doubling to 1 h) and refuses `intervalMs` below 60000. It also re-serves cached readings inside 60 s and
honours `Retry-After` on HTTP 429.

## Status: what is real and what is not
- **Tested against a fake local server only.** It has never talked to the real Whisker service.
- **Sign-in is NOT implemented.** Whisker uses AWS Cognito `USER_SRP_AUTH` (pool/client ids are embedded in pylitterbot, and the
  user id is the `mid` claim of the ID token). Re-implementing SRP-6a with Cognito's HKDF/HMAC details plus refresh without a live
  account to test against was judged too risky. The adapter takes a `TokenProvider` (`getIdToken()`, optional `invalidate()`);
  the shipped `NotImplementedTokenProvider` throws an actionable "auth not implemented" error, so the integration shows offline
  rather than pretending. `WHISKER_EMAIL`/`WHISKER_PASSWORD` are validated in config but not yet used.
- To finish: implement `TokenProvider` (e.g. with `amazon-cognito-identity-js` SRP), return it from the `litterrobot` case in
  `src/registry.ts`, then run `pnpm run doctor` with real credentials and fix any field drift.

## Config
```yaml
- { id: litterbox, kind: litterrobot, email: "${WHISKER_EMAIL}", password: "${WHISKER_PASSWORD}", intervalMs: 120000 }
```
Optional `baseUrl` overrides the GraphQL endpoint (https, or http on loopback for tests). Credentials only via env.

## Readings (source = adapter id)
`litterrobot.online` (bool), `.waste_pct` (%), `.litter_pct` (%), `.status` (string: ready, cleaning, drawer_full, paused,
cat_sensor_timing, empty_cycle, off, offline, unknown, ...), `.cycles_since_empty`, `.last_clean_age_s` (s, from the last
completed cycle in the past 7 days). Never emitted: pet names, pet weights, serials, user ids, the account email, tokens.
Read-only: only GraphQL `query` documents are sent.

## Default rules
`litterrobot-waste-high` (warning at waste >= 80%, clears below 70%) and `litterrobot-offline` (caution after 5 min offline).
