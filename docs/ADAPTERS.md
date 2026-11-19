# Adapters

Every integration implements the small `Adapter` interface from `packages/core` (see [CONTRIBUTING.md](../CONTRIBUTING.md)). All shipped adapters are **read-only**: no adapter currently exposes a command. Adapters other than `sim`, `host` and `docker` have only been tested against fake local servers, not real hardware, unless noted.

| Adapter (`kind`) | Auth | Read / command | Status | Caveats |
|---|---|---|---|---|
| `sim` | none | read | working (demo) | Simulated three-node fleet. Node 2 leaks memory so an alert fires after about 100 s. |
| `host` | none | read | working | Linux only (reads `/proc`). Remove it from macOS configs. |
| `docker` | engine socket access | read | working | Docker or Podman socket. Container list and state only. Needs permission on the socket (root-only for rootful Podman). |
| `unifi` | API key (`${UNIFI_API_KEY}`) | read | built, fake console only | Official local Integration API, GET only, HTTPS only, TLS verified. Self-signed consoles need `pnpm run pin-cert <host>` and `caFile`. Emits client counts only (no names, IPs or MACs). |
| `samsung-tv` | none (no pairing) | read | built, fake server only | One `GET /api/v2/`. A TV in deep standby reads as `off`. No power or key commands. |
| `cast` | none | read | built, fake server only | Static host list, HTTP `eureka_info` only; no CastV2. Shows only your label, never device name, IP or MAC. |
| `rainbird` | LNK password (`${RAINBIRD_PASSWORD}`) | read; opt-in commands | built, fake LNK server only | Status queries by default. With `commands.enabled` it also offers `sprinkler.run-zone`, `sprinkler.stop`, `sprinkler.rain-delay` (see [rainbird.md](rainbird.md)). Crypto and opcodes follow pyrainbird; untested on a real module. |
| `meater` | account email and password (env) | read | built, fake server only | Official cloud API, beta. Probes appear only while a cook is running. Poll slowly (at most 2 requests/min). |
| `litterrobot` | **sign-in NOT implemented** | read | **incomplete** | Unofficial Whisker cloud API. Polling side only, tested on a fake server. Without a `TokenProvider` it reports an actionable error and shows offline. See [litterrobot.md](litterrobot.md). |
| `hue` | app key (`${HUE_APP_KEY}`, bridge button) | read-only | fake bridge only | REST + SSE; the daemon only polls today, SSE streaming is not driven yet. Self-signed cert: pin with `caFile`. |
| `pihole` | v6 password / app password (`${PIHOLE_PASSWORD}`) or v5 token | read-only | fake server only | v6 session POST/DELETE on /api/auth only. |
| `proxmox` | API token (`${PROXMOX_TOKEN_SECRET}`) | read-only | fake server only | Self-signed cert on 8006: pin with `caFile`. |

Cloud adapters (`meater`, `litterrobot`) are best-effort and run behind a circuit breaker, so a dead API never stalls the dashboard. Rain Bird has opt-in irrigation commands. Planned after these: command support (Hue, TV) with a UI confirm step and audit log. ecobee is blocked until its developer portal accepts registrations.
