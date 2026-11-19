# Contributing

Thanks for helping. Short version: write the test first, never commit real data, keep adapters read-only unless a command is clearly justified.

## Setup
    pnpm install
    sh scripts/setup.sh          # installs the pre-commit secret scan
    pnpm -r typecheck && pnpm test

Node 22 and pnpm 10. Before opening a PR, run typecheck, test and build. For UI changes also run `pnpm --filter @sector-001/ui e2e` (Playwright + axe, demo mode; install the browser once with `pnpm --filter @sector-001/ui exec playwright install chromium`).

## Test-first
Write a failing test, watch it fail for the right reason, then implement. Tests never make live calls. Every package must keep at least one test file (`pnpm -r test` fails otherwise). UI tests register `cleanup` after each test; keep an axe sanity test that a known violation is flagged, since jsdom cannot check colour contrast (the Playwright axe run covers a real browser).

## Writing an adapter
The contract is in `packages/core/src/index.ts`:

    interface Adapter {
      readonly id: string;
      readonly kind: string;
      poll?(): Promise<Reading[]>;                  // pull-style
      subscribe?(emit: (r: Reading) => void): () => void;   // push-style; returns unsubscribe
      close?(): Promise<void> | void;
    }
    Reading = { source, metric, value, unit?, at, tags? }

Everything on the dashboard is a `Reading`: `source` is the adapter instance id, `metric` a dotted name such as `unifi.clients.total`, `at` epoch milliseconds.

Checklist for a new adapter (look at `packages/daemon/src/adapters/samsung-tv.ts` or `unifi.ts` as models):
1. **Test first** in `packages/daemon/test/`, against a **fake local server** (loopback port) that mimics the device. No live calls, ever.
2. **No private identifiers**: a test asserting that device names, IPs, MACs, serials, SSIDs, account emails and tokens never appear in emitted readings or errors.
3. **Safe methods only**: a test that the fake server only ever sees GET (or the read-only equivalent). If you add a command, it must be declared with a schema, disabled by default, allow-listed in config, logged, and confirmed in the UI.
4. **Actionable errors** for the likely setup failure (bad key, untrusted certificate, unreachable host) without echoing secrets or raw upstream bodies.
5. Add `src/adapters/<name>.ts` and one `case` in `src/registry.ts`. Non-sim adapters are wrapped in `GuardedAdapter` (timeout, circuit breaker, `adapter.up`). Add a registry test.
6. Default alert rules in `src/default-rules.ts`, a selector in `packages/ui/src/lib/` and a panel in its **own component file** (to keep merges small), and a commented entry in `config/config.example.yaml` using `${ENV_NAME}` for secrets and fake values (see below).
7. A row in `docs/ADAPTERS.md`, honest about status and caveats ("tested against a fake server only" is a valid status).

Prefer official, documented local APIs. Unofficial cloud APIs are allowed only as best-effort adapters behind the circuit breaker with a conservative poll interval and a clear caveat.

## Fixtures must be scrubbed
Test fixtures should use real response shapes but contain no private data. Replace IPs with documentation ranges (`192.0.2.x`, `198.51.100.x`, `203.0.113.x`; `192.168.1.x` is used in the example config), MACs with `00:00:5e:00:53:xx`, and serials, names, SSIDs, emails and tokens with obvious placeholders. Never paste a raw capture into the repo. The pre-commit hook and CI will block common patterns, but they are a backstop, not a review.

## Commits and PRs
Small, focused commits. Describe what you ran. By contributing you agree your work is licensed under the project's MIT license. AI-assisted contributions are welcome if you have read and tested the code and disclose it in the PR.
