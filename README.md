# Sector 001

A self-hosted telemetry and automation dashboard for a home network and server lab, with an original LCARS-inspired interface. The name nods to Sector 001, the Star Trek address for Sol's home sector, the way 127.0.0.1 is home for a machine.

Fan project. Not affiliated with, or endorsed by, Paramount or CBS. No Star Trek assets, fonts or trademarks are used; the visual style is original CSS.

## Status
Milestones 1 and 2 complete: daemon (rules engine with hysteresis, simulated fleet, token-authed HTTP + WebSocket) and a React interface with a small LCARS-inspired component set. Adapters so far: simulated fleet, Linux host (CPU, memory, disk, load from /proc), and Docker/Podman containers over the engine socket, each wrapped in a timeout and circuit breaker. UniFi Network (read-only, official local API, pinned certificate) is built and tested against a simulated console; it has not yet been run against real hardware. A best-effort, unofficial Litter-Robot 4 (Whisker cloud) adapter is also built and tested against a fake server only; its sign-in is not implemented yet (see `docs/litterrobot.md`). A read-only Philips Hue adapter (local API v2, SSE live updates, pinned certificate) is built and tested against a fake bridge only; see `docs/hue.md`. See `docs/DESIGN.md`.

## Try it (demo mode, no hardware)
    pnpm install
    pnpm --filter @sector-001/daemon start      # simulated fleet on 127.0.0.1:8001
    pnpm --filter @sector-001/ui dev            # dashboard on http://127.0.0.1:5173
    pnpm test

Demo mode simulates three nodes. Node 2 slowly leaks memory so you can watch an alert fire after about 100 seconds.

## Check your setup
    pnpm run doctor        # polls each configured adapter once; prints OK or FAIL with a redacted reason

## Real devices
Copy `config/config.example.yaml` to `config/config.yaml` and `.env.example` to `.env`. Secrets are referenced as `${ENV_NAME}` and never committed. Live mode requires a token, binds to loopback only, and is read-only unless a command is explicitly enabled per adapter. Adapters are planned in the order listed in the design doc.

## How this was built
Developed with an AI coding assistant (Halcyon, on the Hermes agent framework) under the direction of Thomas D. Walsh. Behavior is test-first; each increment is verified by tests and by running the real artifact.

## License
MIT
