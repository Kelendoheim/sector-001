# Sector 001

A self-hosted telemetry and automation dashboard for a home network and server lab, with an original LCARS-inspired interface. The name nods to Sector 001, the Star Trek address for Sol's home sector, the way 127.0.0.1 is home for a machine.

Fan project. Not affiliated with, or endorsed by, Paramount or CBS. No Star Trek assets, fonts or trademarks are used; the visual style is original CSS.

## Status
| Area | State |
|---|---|
| Daemon, rules engine, token auth, WebSocket, SQLite history | working, unit and e2e tested |
| UI (nodes, network, alerts, command audit) | working in demo mode; Playwright + axe on the demo |
| `sim`, `host`, `docker` adapters | run against real systems |
| All other adapters (UniFi, Hue, Pi-hole, Proxmox, TV, Cast, Rain Bird, MEATER, Nanoleaf, Roborock sidecar, Litter-Robot) | verified against fake servers only, **not real hardware** |
| Commands (confirm + audit) | built, off by default, fake-server tested |
| Container demo | built and run on Podman 5.7 here; not yet run under Docker or in CI |
| GitHub CI workflow | written, never run on GitHub |

Milestones 1 to 3 (adapters) are merged: daemon (rules engine with hysteresis, token-authed HTTP + WebSocket), a React interface with a small LCARS-inspired component set, and the adapters below. Only `sim`, `host` and `docker` have run against real systems; the rest are tested against fake local servers and have **not** been run on real hardware. `litterrobot` is incomplete: its sign-in is not implemented (see `docs/litterrobot.md`). `nanoleaf` (read-only, opt-in commands; see `docs/nanoleaf.md`) is built the same way. `hue`, `pihole` and `proxmox` (read-only) are merged but, like the rest, untested on real hardware. `roborock` (read-only status and consumables) talks to a small loopback Python sidecar in `sidecar/roborock`; see `docs/roborock.md`. It is tested against fakes only and needs a one-time interactive login by you.

## Adapters
| Adapter | What it reads | Status |
|---|---|---|
| `sim` | simulated three-node fleet (demo) | working |
| `host` | CPU, memory, disk, load (`/proc` on Linux; `node:os` + `vm_stat` on macOS) | working on Linux; macOS unit-tested, awaiting a real run |
| `docker` | Docker/Podman container state over the engine socket | working |
| `unifi` | UniFi Network via the official local API (counts only) | fake console only |
| `samsung-tv` | TV online/power state (read-only) | fake server only |
| `cast` | Google Cast device online state | fake server only |
| `rainbird` | Rain Bird LNK status (read-only) | fake server only |
| `meater` | MEATER probe temperatures (cloud, beta) | fake server only |
| `litterrobot` | Litter-Robot 4 (unofficial cloud); **sign-in not implemented** | incomplete |

Full table with auth, read/command and caveats: [docs/ADAPTERS.md](docs/ADAPTERS.md). All adapters are read-only today.

## Architecture
    adapters (poll / subscribe)  ->  Hub  ->  RulesEngine (edge-triggered alerts)
                                      |
                       Fastify HTTP + WebSocket (loopback, token)  ->  React UI
- `packages/core`: zod schemas (`Reading`, `AlertEvent`, `Rule`) and the `Adapter` interface. Everything on screen is a `Reading`.
- `packages/daemon`: adapters behind a timeout and circuit breaker (`GuardedAdapter`), the rules engine, config loader, `doctor` CLI.
- `packages/ui`: React + Vite, plain CSS tokens, no CSS framework, keyboard and reduced-motion friendly.
Design notes: [docs/DESIGN.md](docs/DESIGN.md).

## Quickstart (demo mode, no hardware)

![Sector 001 dashboard, desktop, demo mode](docs/media/desktop.png)

**Container (podman or docker), one command:**

    podman compose up --build      # or: docker compose up --build
    # open http://127.0.0.1:8001

The container serves the built UI and the API on one port, published on the host's **127.0.0.1 only**, with simulated data. It runs as a non-root user with a read-only root filesystem, all capabilities dropped, `no-new-privileges` and tmpfs for data. No secrets are baked in. Stop it with `podman compose down`. Threat model: [SECURITY.md](SECURITY.md#container-demo).

**From source** (Node 22+, pnpm 10: `npm i -g pnpm@10`):

    pnpm install
    pnpm --filter @sector-001/daemon start      # simulated fleet on 127.0.0.1:8001
    pnpm --filter @sector-001/ui dev            # dashboard on http://127.0.0.1:5173
    pnpm -r typecheck && pnpm lint && pnpm test
    pnpm --filter @sector-001/ui e2e            # optional: Playwright + axe in demo mode

Demo mode simulates three nodes. Node 2 slowly leaks memory so you can watch an alert fire after about 100 seconds.

| Desktop | Mobile |
|---|---|
| ![desktop](docs/media/desktop.png) | ![mobile](docs/media/mobile.png) |

![Short demo recording](docs/media/demo.gif)

All media is captured in demo mode from simulated data (`pnpm run demo-media`).

## Check your setup
    pnpm run doctor        # polls each configured adapter once; prints OK or FAIL with a redacted reason

## Real devices
Copy `config/config.example.yaml` to `config/config.yaml` and `.env.example` to `.env`. Secrets are referenced as `${ENV_NAME}` and never committed. Live mode requires a token, binds to loopback only (the container demo's `exposeDemo` is rejected in live mode), and is read-only unless a command is explicitly enabled per adapter. See [SECURITY.md](SECURITY.md) for the threat model.

## How this was built
Developed with an AI coding assistant (Halcyon, on the Hermes agent framework) under the direction of Thomas D. Walsh. Behavior is test-first; each increment is verified by tests and by running the real artifact.

## Contributing and security
See [CONTRIBUTING.md](CONTRIBUTING.md) (adapter-writing guide, test-first, scrubbed fixtures) and [SECURITY.md](SECURITY.md). Run `sh scripts/setup.sh` to install the pre-commit secret scan.

## License
MIT
