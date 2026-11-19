# Roborock (read-only, via a local Python sidecar)

Status: built and tested against fakes only (Python library mocked, fake sidecar for the daemon). **Not run against a real vacuum or the real Roborock cloud.** Design and risk analysis: [VETTING-robots.md](VETTING-robots.md) section 1.

```
Sector daemon --GET, 127.0.0.1:8008, bearer token--> roborock-sidecar --LAN TCP 58867 / Roborock cloud--> vacuum
```

What you get: state, battery, charging, error code, last clean area and time, and percent remaining for each consumable. What you do not get (by design, v1): the map, room names, camera or obstacle photos, any command that moves or changes the vacuum.

**ToS note.** `python-roborock` is an unofficial client of Roborock's private API. Roborock's terms have not been reviewed. Observed enforcement elsewhere is throttling (hours), not bans, but you are accepting that risk. The sidecar caches for at least 60 s, uses a circuit breaker, and never retries a login.

## Setup (you do all of this yourself; never paste the code or password into chat)

Needs Python 3.11 or newer. Replace `/opt/roborock-sidecar` with a directory you own (`~/roborock-sidecar` on macOS).

1. **Check the vacuum is reachable** from the host (use its LAN IP; a DHCP reservation is recommended): `nc -vz <vacuum-ip> 58867`. Without this it falls back to cloud-only polling.
2. **Create the venv and install the pinned, hashed dependencies**
   ```
   python3 -m venv /opt/roborock-sidecar/venv
   /opt/roborock-sidecar/venv/bin/pip install --require-hashes -r sidecar/roborock/requirements.txt
   /opt/roborock-sidecar/venv/bin/pip install --no-deps sidecar/roborock
   ```
3. **Pick where the session is stored.** `export ROBOROCK_STATE_DIR=/var/lib/roborock-sidecar` (Linux/systemd) or `~/Library/Application Support/roborock-sidecar` (macOS). The directory is created `0700`.
4. **Log in once, interactively:** `/opt/roborock-sidecar/venv/bin/roborock-login`. It asks for your Roborock email, Roborock emails you a code, you type the code (hidden). The session is saved to `credentials.json` with mode `0600`. It takes no arguments and requests one code and makes one login attempt; if it fails, wait before trying again (Roborock throttles).
5. **Generate the sidecar token** (this is not your Roborock password): `openssl rand -hex 24`. Put it in `.env` for the daemon as `ROBOROCK_SIDECAR_TOKEN=...` and give the same value to the sidecar through the unit's `EnvironmentFile` (systemd) or the wrapper script (launchd), both mode `0600`. Never on a command line.
6. **Start the sidecar.** Templates with comments: [`sidecar/roborock/deploy/roborock-sidecar.service`](../sidecar/roborock/deploy/roborock-sidecar.service) (systemd, `DynamicUser`, `ProtectSystem=strict`, ...) and [`com.example.roborock-sidecar.plist`](../sidecar/roborock/deploy/com.example.roborock-sidecar.plist) (launchd). For a manual run:
   ```
   ROBOROCK_SIDECAR_TOKEN=... ROBOROCK_SIDECAR_PORT=8008 /opt/roborock-sidecar/venv/bin/roborock-sidecar
   ```
7. **Check it listens on loopback only and answers:**
   ```
   nc -vz 127.0.0.1 8008
   curl -s -H "Authorization: Bearer $ROBOROCK_SIDECAR_TOKEN" http://127.0.0.1:8008/health
   ```
   `/health` never calls Roborock. `/status` and `/consumables` do, at most once a minute each. `needs_login: true` means step 4 has to be redone.
8. **Daemon config** (`config/config.yaml`; secrets only in `.env`):
   ```yaml
   adapters:
     - { id: vacuum, kind: roborock, baseUrl: "http://127.0.0.1:8008", token: "${ROBOROCK_SIDECAR_TOKEN}", intervalMs: 60000 }
   ```
   `baseUrl` must be loopback; the daemon refuses anything else. `intervalMs` must be at least 30000.

## Environment variables (sidecar)

| Variable | Default | Notes |
|---|---|---|
| `ROBOROCK_SIDECAR_TOKEN` | required | 16+ characters. |
| `ROBOROCK_SIDECAR_HOST` | `127.0.0.1` | Only `127.0.0.1`, `localhost` or `::1`; anything else exits with an error. |
| `ROBOROCK_SIDECAR_PORT` | `8008` | |
| `ROBOROCK_STATE_DIR` | `$STATE_DIRECTORY`, else `~/.local/state/roborock-sidecar` | Holds `credentials.json` (0600). |
| `ROBOROCK_CREDENTIALS_FILE` | `<state dir>/credentials.json` | |
| `ROBOROCK_CACHE_TTL_S` | `60` | Minimum 60. |

## Behaviour you should know

- **Session invalid or missing:** the sidecar answers `{"ok":false,"needs_login":true}` and stops calling Roborock until `credentials.json` changes. The daemon shows `adapter.up = false`, a `roborock.needs_login` reading with fixed text, and a warning after one minute. Fix: run `roborock-login`; the sidecar notices the new file without a restart.
- **Vacuum or cloud unreachable:** the sidecar serves the last good data marked `stale` with its age, then 503 if there is none. After 3 consecutive failures the circuit opens for 5 minutes, doubling up to 1 hour. The daemon has its own breaker on top.
- **Supported models:** V1-protocol vacuums only (S-series, Q5/Q-Revo class and similar). B01 (Q7/Q10) and A01 (Dyad, Zeo) devices are skipped; the sidecar then reports unavailable.
- **Consumable percentages** use the library's replacement intervals (main brush 300 h, side brush 200 h, filter 150 h, sensors 30 h, strainer and cleaning brush by count). They are estimates, not the app's figures.
- **Logs** redact email, device ids, IPs, tokens and long opaque strings, but treat them as sensitive anyway.

## Alerts (default rules)

| Rule | Fires | Clears |
|---|---|---|
| `roborock-battery-low` | battery under 15% and not charging | 25% or on the charger |
| `roborock-error` | error code above 0 for 60 s | code 0 |
| `roborock-consumable-low` | any consumable under 10% | 20% |
| `roborock-stuck` | paused for 30 min | any other state |
| `roborock-offline` | state `device_offline` for 10 min | any other state |
| `roborock-data-stale` | sidecar data older than 15 min for 5 min | under 5 min old |
| `roborock-needs-login` | login needed for 1 min | login restored |

## Tests

```
cd sidecar/roborock
python3 -m venv .venv && .venv/bin/pip install --require-hashes -r requirements.txt && .venv/bin/pip install -r requirements-dev.txt && .venv/bin/pip install --no-deps -e .
.venv/bin/python -m pytest
pnpm --filter @sector-001/daemon test   # roborock.test.ts uses a fake sidecar
```
No test calls Roborock. Updating the library: change `requirements.in`, run `pip-compile --generate-hashes --allow-unsafe --strip-extras requirements.in`, re-check the `status`/`consumables` field names in `backend.py`, and re-run everything.

## Revoking access

Delete `credentials.json`; to invalidate the session server-side, sign out of all devices from the Roborock app or change the account password.
