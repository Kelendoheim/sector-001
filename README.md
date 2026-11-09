# Sector 001

A self-hosted telemetry and automation dashboard for a home network and server lab, with an original LCARS-inspired interface. The name nods to Sector 001, the Star Trek address for Sol's home sector, the way 127.0.0.1 is home for a machine.

Fan project. Not affiliated with, or endorsed by, Paramount or CBS. No Star Trek assets, fonts or trademarks are used; the visual style is original CSS.

## Status
Milestone 1 in progress. The daemon (rules engine, simulated fleet, config loader, HTTP + WebSocket server with token auth) is built and tested. The React interface is next. See `docs/DESIGN.md` for the architecture and milestones.

## Try it (demo mode, no hardware)
    pnpm install
    pnpm --filter @sector-001/daemon start      # simulated fleet on 127.0.0.1:8001
    pnpm test

Demo mode simulates three nodes. Node 2 slowly leaks memory so you can watch an alert fire after about 100 seconds.

## Real devices
Copy `config/config.example.yaml` to `config/config.yaml` and `.env.example` to `.env`. Secrets are referenced as `${ENV_NAME}` and never committed. Live mode requires a token, binds to loopback only, and is read-only unless a command is explicitly enabled per adapter. Adapters are planned in the order listed in the design doc.

## How this was built
Developed with an AI coding assistant (Halcyon, on the Hermes agent framework) under the direction of Thomas D. Walsh. Behavior is test-first; each increment is verified by tests and by running the real artifact.

## License
MIT
