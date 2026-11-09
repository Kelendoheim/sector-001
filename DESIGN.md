# <NAME TBD> — design (rev 2, Nov 9 2026)

A self-hosted telemetry and automation dashboard for a home network and server lab,
with an LCARS-inspired interface. Fan project; not affiliated with or endorsed by
Paramount/CBS. No Star Trek assets are used; the look is original CSS.

## Goals (in order)
1. Real data from real devices, through one small adapter interface so new devices are cheap to add.
2. A demo mode with simulated devices so anyone can run it in 60 seconds with no hardware.
3. A typed, tested, accessible React front end. Looks great; also usable with a keyboard and screen reader.
4. Alert rules that turn state changes into in-universe messages, with action hooks.

## Architecture
- packages/core: shared TypeScript types, zod schemas for readings/events/commands.
- packages/daemon: Node + TypeScript. Adapter runner, in-memory ring buffer + SQLite history,
  rules engine, Fastify HTTP + WebSocket. Loopback by default.
- packages/ui: React + Vite. Component library (Elbow, Bar, Pill, Readout, Sparkline, AlertBanner),
  no CSS framework; design tokens as CSS variables; prefers-reduced-motion honored.
- packages/adapters/*: one folder per integration. Each exports { id, capabilities, poll() | subscribe(), command?() }.
- Config: one YAML file (gitignored) + env for secrets. Example config committed with fake values.

## Adapter contract (keeps it open-ended)
  interface Adapter { id; kind; init(cfg); poll?(): Reading[]; subscribe?(emit): Unsubscribe; commands?: Record<string, CommandSpec> }
  Reading = { source, metric, value, unit?, at, tags? }. Commands are declared with schemas and
  default to disabled; each must be allow-listed in config.

## Order of adapters
 0 sim (demo)     1 system/Docker/SSH host metrics     2 UniFi     3 Hue (SSE)
 4 Rain Bird      5 Pi-hole / home server (Proxmox)    6 Samsung TV (command)
 7 MEATER         8 Roborock / Litter-Robot (cloud, fragile; best-effort)    ecobee: blocked, revisit.

## Safety and privacy (this controls real things in a real home)
- Bind 127.0.0.1; remote access via SSH tunnel or an authenticating reverse proxy. Token auth on HTTP and WS.
- Read-only by default. Commands (lights, sprinklers, TV) are per-adapter opt-in, logged, rate-limited.
- Sprinklers and anything physical: confirm step in the UI; no automated rule may start irrigation without an explicit rule flag.
- Secrets only in env or a gitignored file. Public repo contains no real IPs, MACs, device names, room names or tokens.
- Screenshots/demo data are simulated. Redact before publishing anything captured from the real network.
- Cloud-account adapters (Whisker, Roborock, MEATER) store credentials locally; Dane enters them, never chat.

## Alerts
Rule: when <metric predicate> holds for <duration>, raise <severity> with a message template and optional action.
Message packs are data files (e.g. packs/trek.yaml, packs/plain.yaml) so the theme is swappable, with a plain-English fallback
and the real metric always shown beside the flavor text.

## Testing
vitest for core + adapters (recorded fixtures, no live calls), rules-engine property tests, Playwright
smoke + axe accessibility check on the UI, GitHub Actions CI, one-command `docker compose up` demo.

## Milestones
M1 skeleton + sim adapter + WebSocket stream + 3 UI components + CI.   M2 host/Docker metrics + alert engine + trek pack.
M3 UniFi + Hue.   M4 Rain Bird, Pi-hole, Proxmox.   M5 commands (Hue/TV) with confirm + audit log.   M6 polish, README, demo GIF, docs.

## Rev 2 changes (Dane, Nov 9)
- Ready for real devices and real keys from day one; publishable on GitHub from day one. Same code path for demo and real mode.
- Original LCARS-inspired look, own name; no Trek trademarks in name, assets or fonts (use an open-licensed condensed sans).

### Real-data readiness
- config/config.example.yaml (committed, fake values) and config/config.yaml (gitignored). Secrets are referenced as ${ENV_NAME} and loaded from .env (gitignored) or the process environment. Config validated by zod at startup with errors that name the field, never print the secret.
- `bridge doctor`: checks each configured adapter (reachable, authenticated, capabilities found, read-only vs command-enabled) and prints a redacted report. This is also the test harness when you add a key.
- `bridge record <adapter>`: captures one real poll to a fixture with IPs, MACs, serials, SSIDs, names and tokens scrubbed by a rule list. Fixtures feed the unit tests, so tests use real response shapes but contain no private data.
- Per-adapter timeouts, backoff, and a circuit breaker so a dead cloud API never stalls the dashboard.
- History in SQLite under a gitignored data/ directory; retention configurable.

### Publishable from day one
- MIT license, README with a demo-mode quickstart, SECURITY.md, .env.example.
- CI: typecheck, lint, vitest, Playwright + axe on the UI in demo mode, build, and gitleaks secret scan on every push.
- Pre-commit hook (gitleaks) installed by a setup script; .gitignore covers config, .env, data/, captures/.
- Git history stays clean: no real config ever committed, so no history rewrite needed later.
- Screenshots and GIFs are made only in demo mode.
- Discloses AI-assisted development in the README, like Poison.
