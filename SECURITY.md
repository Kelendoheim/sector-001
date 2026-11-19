# Security

Sector 001 reads from, and may one day control, devices in a real home. This document states what it protects and what it does not.

## Threat model

**Assets:** device credentials (API keys, cloud passwords), the layout and device inventory of a home network, and (in the future) the ability to operate physical things.

**Trust boundary:** the machine running the daemon. Anyone with a shell as the daemon's user can read its config and `.env`; that is out of scope.

**Attackers considered:**
- Other hosts on the LAN or internet trying to reach the daemon.
- Other local web pages or users trying to use the daemon through a browser.
- Accidental disclosure: committing keys, IPs, MACs or device names to a public repository, or posting screenshots of a real network.
- A malicious or broken upstream device/cloud response.

## Controls

- **Loopback bind.** Live mode refuses to start unless `server.host` is loopback. Reach it remotely through an SSH tunnel or an authenticating reverse proxy that you operate. Do not expose it directly.
- **Token auth.** Live mode requires `server.token` of at least 16 characters. HTTP and WebSocket requests need it (`Authorization: Bearer` or `?token=`), compared in constant time. Only `/healthz` is open. Generate it with a CSPRNG, for example `openssl rand -hex 24`. The UI takes `?token=` once and stores it in `localStorage`; avoid sharing URLs that contain it. Demo mode has no token and carries only simulated data.
- **Read-only by default.** Adapters send no commands unless `commands.enabled` is set per adapter. Commands are then allow-listed in config, rate-limited, validated against a zod schema, confirmed in a second step (always for physical ones) and audited ([docs/commands.md](docs/commands.md)). No automated rule may start irrigation without an explicit rule flag.
- **Audit log.** Every command step is appended to a 0600 JSONL file in `data/` with secrets redacted. Records form a hash chain (each carries the SHA-256 of the previous line), the file rotates by size with the chain carried across, and `pnpm run bridge audit-verify` plus a check at daemon start report breaks. This detects accidental damage and naive edits, deletions, insertions and reordering. It does **not** stop or detect an attacker who can write the file and rewrites the whole chain, and it cannot see removal of the newest records. Setting `AUDIT_HMAC_KEY` makes rewriting require that key (which must be out of the attacker's reach); keeping a copy of the latest hash elsewhere is the only real anchor.
- **Proposals survive restarts safely.** Pending proposals are persisted (0600). A proposal is marked `executing` on disk before the device is touched and is never re-run after a restart; ones that expired while down are expired and audited. The file is not authenticated, but restored proposals are re-checked against their hash, the current schema and policy.
- **Secrets handling.** Secrets are referenced as `${ENV_NAME}` in YAML and live in a gitignored `.env` or the process environment. Config errors name the field, never the value. Adapters never emit raw upstream error text, and never emit names, IPs, MACs, serials, SSIDs, account emails or tokens as readings. `config/config.yaml`, `.env*` (except `.env.example`), `data/`, `captures/` and `*.pem` are gitignored.
- **Network clients.** LAN adapters use GET or read-only protocol queries. UniFi uses HTTPS with verification; a self-signed console is handled by pinning its exact certificate, never by disabling verification globally. Each non-demo adapter has a timeout and circuit breaker.
- **Secret scanning.** A pre-commit hook (`scripts/setup.sh`) and CI (gitleaks on full history) look for keys, private-key blocks, IPs and MACs.

## Container demo

`compose.yaml` runs demo mode in a container. Inside it the daemon must listen on `0.0.0.0`, so the config has `server.exposeDemo: true`. Decisions:

- **What is exposed:** a token-less API and the built UI, serving simulated data only. No real device, credential or config exists in the image (`.dockerignore` excludes `.env`, `config/config.yaml`, `data/`, `*.pem`).
- **Where:** compose publishes `127.0.0.1:8001:8001`, so only processes on the host can reach it. Changing that mapping to `8001:8001` exposes an unauthenticated demo to your network; it still holds only fake data, but do not do it on an untrusted network. Local users on the host (and any web page in a local browser) can read it, which is acceptable for fake data.
- **Config guard (`parseConfig`):** a non-loopback bind in demo mode is refused unless `exposeDemo: true`, and then only with `kind: sim` adapters, no commands and at least one adapter. Live mode ignores none of this: it still requires a 16+ char token, loopback, and rejects `exposeDemo` and `staticDir`.
- **Static UI:** the daemon serves `server.staticDir` only in demo mode with no token (it throws otherwise). Path traversal, NUL and backslashes are rejected, GET/HEAD only, `/api/*` never falls back to the UI, and responses carry CSP, `nosniff`, `X-Frame-Options: DENY`. Behind the same auth rules means: with a token set, static serving is refused rather than left open.
- **Container hardening:** non-root user, read-only root filesystem, `cap_drop: ALL`, `no-new-privileges`, tmpfs `/data` and `/tmp` (history is lost on restart), pids and memory limits. No docker/podman socket is mounted; the `docker` adapter is not available in the demo.
- **Not covered:** no TLS, no rate limiting, a published port is only as private as the host's loopback. For real devices use the source install with a token behind an SSH tunnel, not this image.

## Known limitations

- The audit hash chain has no external anchor; see the Audit log control above. Pre-existing logs verify as `legacy` up to the point the chain starts.
- A command interrupted by a daemon crash is reported `failed (interrupted)`; whether the device acted is unknown.

- Token in the query string can appear in browser history and proxy logs; prefer the Bearer header for scripts.
- No TLS in the daemon itself. Use a tunnel or proxy for anything beyond loopback.
- Adapters other than `sim`, `host` and `docker` are verified only against fake servers, not real hardware.
- The grep-based fallback scan is a coarse backstop, not a replacement for gitleaks.

## Reporting a vulnerability

Please do not open a public issue for security problems. Use GitHub's private vulnerability reporting (the repository's **Security** tab, then **Report a vulnerability**) once the repository is published. If that is unavailable, open an issue that asks for a private contact channel without including details. Include affected version or commit, reproduction steps, and impact. Expect an acknowledgement within a few days; this is a hobby project maintained on a best-effort basis.

If you find that a real credential has been committed, report it the same way and rotate the credential immediately; assume it is compromised.
