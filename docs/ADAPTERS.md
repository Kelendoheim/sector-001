# Adapters

Every integration implements the small `Adapter` interface from `packages/core` (see [CONTRIBUTING.md](../CONTRIBUTING.md)). Adapters are **read-only** unless they declare commands AND the operator enables them per adapter (`commands.enabled`, see [commands.md](commands.md)). `sim`, `samsung-tv` and `cast` can declare commands; everything else cannot. Adapters other than `sim`, `host` and `docker` have only been tested against fake local servers, not real hardware, unless noted.

| Adapter (`kind`) | Auth | Read / command | Status | Caveats |
|---|---|---|---|---|
| `sim` | none | read | working (demo) | Simulated three-node fleet. Node 2 leaks memory so an alert fires after about 100 s. |
| `host` | none | read | working | Linux reads `/proc`; macOS uses `node:os` + `vm_stat` (unit-tested, first real run pending). |
| `docker` | engine socket access | read | working | Docker or Podman socket. Container list and state only. Needs permission on the socket (root-only for rootful Podman). |
| `unifi` | API key (`${UNIFI_API_KEY}`) | read | built, fake console only | Official local Integration API, GET only, HTTPS only, TLS verified. Self-signed consoles need `pnpm run pin-cert <host>` and `caFile`. Emits client counts only (no names, IPs or MACs). |
| `samsung-tv` | none to read; pairing token (`${SAMSUNG_TV_TOKEN}`) for commands | read; opt-in commands | built, fake server only | Poll: one `GET /api/v2/`. A TV in deep standby reads as `off`. Commands `tv.key`, `tv.volume`, `tv.power-on` (Wake-on-LAN), `tv.power-off`, only when `commands.enabled`. See [samsung-cast-commands.md](samsung-cast-commands.md). |
| `cast` | none | read; opt-in commands | built, fake server only | Static host list, HTTP `eureka_info` for polling. Commands `cast.set-volume`, `cast.mute`, `cast.stop` use a minimal CastV2 client (TLS 8009, unauthenticated) only when `commands.enabled`. Shows only your label, never device name, IP or MAC. |

| `rainbird` | LNK password (`${RAINBIRD_PASSWORD}`) | read; opt-in commands | built, fake LNK server only | Status queries by default. With `commands.enabled` it also offers `sprinkler.run-zone`, `sprinkler.stop`, `sprinkler.rain-delay` (see [rainbird.md](rainbird.md)). Crypto and opcodes follow pyrainbird; untested on a real module. |
| `meater` | account email and password (env) | read | built, fake server only | Official cloud API, beta. Probes appear only while a cook is running. Poll slowly (at most 2 requests/min). |
| `litterrobot` | **sign-in NOT implemented** | read | **incomplete** | Unofficial Whisker cloud API. Polling side only, tested on a fake server. Without a `TokenProvider` it reports an actionable error and shows offline. See [litterrobot.md](litterrobot.md). |
| `hue` | app key (`${HUE_APP_KEY}`, bridge button) | read-only; opt-in commands `light.set`, `group.set`, `scene.activate` | fake bridge only | REST + SSE; the daemon only polls today, SSE streaming is not driven yet. Self-signed cert: pin with `caFile`. |
| `nanoleaf` | auth token (`${NANOLEAF_TOKEN}`, power-button pairing) | read-only; opt-in commands `nanoleaf.set`, `nanoleaf.effect` | fake controller only | Plain HTTP :16021, token in the URL path (LAN only). See [nanoleaf.md](nanoleaf.md). |
| `pihole` | v6 password / app password (`${PIHOLE_PASSWORD}`) or v5 token | read-only | fake server only | v6 session POST/DELETE on /api/auth only. |
| `proxmox` | API token (`${PROXMOX_TOKEN_SECRET}`) | read-only | fake server only | Self-signed cert on 8006: pin with `caFile`. |
| `roborock` | sidecar bearer token (`${ROBOROCK_SIDECAR_TOKEN}`); Roborock login lives only in the sidecar's 0600 file | read-only (no commands, no map) | fake sidecar only | Python sidecar on loopback (`sidecar/roborock`, `python-roborock==7.23.2`, hashed). Unofficial cloud API: ToS grey area, long poll interval, needs a one-time `roborock-login` that Dane runs himself. See [roborock.md](roborock.md). |

Cloud adapters (`meater`, `litterrobot`) are best-effort and run behind a circuit breaker, so a dead API never stalls the dashboard. Commands are opt-in per adapter (`commands.enabled`, allow-list, confirm step, audit log): Hue, Nanoleaf ([nanoleaf.md](nanoleaf.md)), Samsung TV and Cast ([samsung-cast-commands.md](samsung-cast-commands.md)) and Rain Bird ([rainbird.md](rainbird.md)). ecobee is blocked until its developer portal accepts registrations.

## Sidecar pattern

Integrations that need a library we do not want in the daemon (currently `roborock`) run as a separate local process. The rules, all enforced in code and tests:

- The sidecar binds loopback only and refuses anything else; the adapter refuses a non-loopback `baseUrl`.
- GET-only JSON with a bearer token (16+ chars, constant-time compare, from an environment variable or a 0600 file, never argv).
- The daemon treats the sidecar response as untrusted: zod-validated, unknown fields dropped, free text never shown.
- Vendor credentials exist only in the sidecar's 0600 state file, created by a one-shot interactive login that the owner runs. The service never logs in on its own and never retries a rejected login.
- Pinned dependencies with hashes (`pip install --require-hashes`) and `pip-audit` in CI.
