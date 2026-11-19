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
- **Read-only by default.** No shipped adapter sends commands. When commands arrive they will be opt-in per adapter, allow-listed in config, logged and rate-limited, with a UI confirm step for anything physical. No automated rule may start irrigation without an explicit rule flag.
- **Secrets handling.** Secrets are referenced as `${ENV_NAME}` in YAML and live in a gitignored `.env` or the process environment. Config errors name the field, never the value. Adapters never emit raw upstream error text, and never emit names, IPs, MACs, serials, SSIDs, account emails or tokens as readings. `config/config.yaml`, `.env*` (except `.env.example`), `data/`, `captures/` and `*.pem` are gitignored.
- **Network clients.** LAN adapters use GET or read-only protocol queries. UniFi uses HTTPS with verification; a self-signed console is handled by pinning its exact certificate, never by disabling verification globally. Each non-demo adapter has a timeout and circuit breaker.
- **Secret scanning.** A pre-commit hook (`scripts/setup.sh`) and CI (gitleaks on full history) look for keys, private-key blocks, IPs and MACs.

## Known limitations

- Token in the query string can appear in browser history and proxy logs; prefer the Bearer header for scripts.
- No TLS in the daemon itself. Use a tunnel or proxy for anything beyond loopback.
- Adapters other than `sim`, `host` and `docker` are verified only against fake servers, not real hardware.
- The grep-based fallback scan is a coarse backstop, not a replacement for gitleaks.

## Reporting a vulnerability

Please do not open a public issue for security problems. Use GitHub's private vulnerability reporting (the repository's **Security** tab, then **Report a vulnerability**) once the repository is published. If that is unavailable, open an issue that asks for a private contact channel without including details. Include affected version or commit, reproduction steps, and impact. Expect an acknowledgement within a few days; this is a hobby project maintained on a best-effort basis.

If you find that a real credential has been committed, report it the same way and rotate the credential immediately; assume it is compromised.
