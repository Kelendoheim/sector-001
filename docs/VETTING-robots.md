# Vetting: Roborock and Moorebot Scout adapters

Research only; no adapter code. Checked 2026-11-19 via GitHub/PyPI/NVD APIs and the pages cited. Re-verify before building. Items marked **[unverified]** were not confirmed from a source and need Dane's hardware or a closer read.

Posture reference: `docs/DESIGN.md` "Safety and privacy" (loopback bind, token auth, read-only by default, secrets only in env/gitignored file, cloud-account credentials entered by Dane locally, never in chat).

## Verdicts

| Device | Verdict | Build next? |
|---|---|---|
| Roborock vacuum | **GO, conditional**: read-only, Python sidecar, circuit-broken, default-off commands | **Yes, build first** |
| Moorebot Scout | **NO-GO on the LAN as it stands. Conditional GO** only after VLAN isolation, SSH credentials changed, and a one-way read-only gateway | No; defer (docs-only hardening checklist now) |

Reason for the order: Roborock has an actively maintained library with a documented, read-only-friendly API and a Home Assistant integration to cross-check against. Scout's only data path is unauthenticated ROS 1 on a device with public default credentials, and its useful telemetry is thin (battery plus a few sensors).

---

## 1. Roborock

### 1.1 Candidates and evidence

| Item | Value | Source |
|---|---|---|
| Library | `python-roborock`, repo now `Python-roborock/python-roborock` (old `humbertogontijo/` URL returns 301) | GitHub API: https://api.github.com/repos/humbertogontijo/python-roborock |
| Version to pin | **7.23.2** (PyPI + tag `v7.23.2`, released 2026-11-16) | https://pypi.org/project/python-roborock/ |
| Tag commit | `109f433556e3c30c08eae34dbb2549f516509967` (`git/ref/tags/v7.23.2` points to annotated tag object `5f26d644…`) | https://github.com/Python-roborock/python-roborock/releases/tag/v7.23.2 |
| License | **Apache-2.0** (`pyproject.toml`, GitHub license API) | https://github.com/Python-roborock/python-roborock/blob/v7.23.2/pyproject.toml |
| Python | >=3.11,<4 | PyPI metadata |
| Runtime deps | aiohttp, aiomqtt, construct, paho-mqtt, protobuf, pycryptodome(x), pyrate-limiter, vacuum-map-parser-roborock | PyPI `requires_dist` |
| Health | Created 2023-02-15; 251 stars; **80 open issues/PRs**; last push 2026-11-19; 8 releases in the 11 days to 11-16 (semantic-release). Top contributors: Lash-L 292, allenporter 224, humbertogontijo 200 (plus dependabot) | GitHub API |
| HA integration | `roborock` core integration, `iot_class: local_polling`, quality scale **silver**, codeowners @Lash-L and @allenporter (same maintainers), pins `python-roborock==7.22.2` and `vacuum-map-parser-roborock==0.1.5`; 33 open HA issues labelled roborock | https://github.com/home-assistant/core/blob/dev/homeassistant/components/roborock/manifest.json |
| HA docs | https://www.home-assistant.io/integrations/roborock/ |
| Node/TS alternatives | Only third-party wrappers (matterbridge, homebridge, ioBroker plugins; e.g. `iobroker.roborock` 0.8.0, `homebridge-roborock-vacuum` 2.5.0). No standalone, maintained TS protocol library found via npm search. | https://registry.npmjs.org/-/v1/search?text=roborock |

Risk note: the pace is high (80 open items, near-daily feature PRs such as V1 dock/mop settings). Fast iteration means frequent fixes for new models but also API churn between minors. Pin exactly, and upgrade deliberately after rerunning fixtures.

### 1.2 Protocols and transport

Per README and the HA docs:
- **V1**: most vacuums. Traits `status`, `consumables`, `maps`, `command`.
- **A01**: Dyad wet/dry and Zeo washer-dryer. Cloud-MQTT only; HA says these "do **not** support local communication".
- **B01**: Q7/Q10-class (code paths `b01`, Q7/Q10 in recent commits and the HA "Q7 series" notes). Compatibility "varies" per HA; newer Q variants may fail to connect. Q-series may have partial local control via Matter.
- **Local**: TCP to the vacuum on **port 58867** (`_PORT = 58867` in `roborock/devices/transport/local_channel.py`). HA: "Local communication is preferred when possible."
- **Cloud**: Roborock MQTT broker (outbound **8883**) plus HTTPS web API. The library discovers devices and the per-device **local key** through the cloud; this requires a login.
- **Not fully local**: HA states "Despite this integration's IoT class being local polling, cloud access is required". When the vacuum is offline from the internet it blocks its local API until it reaches Roborock servers. Maps and routines are always fetched via cloud.

So: **local-for-polling, cloud-for-setup/fallback/maps**. A fully offline setup is not realistic with the official firmware (Matter is the only offline path, with fewer sensors).

### 1.3 Auth flow

README example: `RoborockApiClient(username=email)` then `request_code()` (Roborock emails a code), `code_login(code)`, returns `user_data` (contains the session credentials/rriot MQTT credentials). `create_device_manager(UserParams(username, user_data))` then lists devices. HA's setup asks for email, region (US/EU/RU/CN, "Auto" default; the region shown in the app is the account's country, not always the server region), and the code.
- The email code login is interactive. Passwords are not stored. The persisted secret is `user_data` (a long-lived bearer-style credential), which must be stored 0600 outside the repo.
- A password login (`pass_login`) exists in the library history (issue #360) but code login is the documented path; do not use it.
- Roborock account and app must already exist and the device be paired in the app (HA prerequisites).
- Issue #360 (open since 2025-04-05): `pass_login` returned "request too frequency - response code: 9002" for 16+ hours with the reporter unable to reset their password. A login loop is a real way to get locked out. **The sidecar must never retry login automatically.**

### 1.4 Data available (read-only subset)

From HA docs "Supported functionality" (entity list) and README traits:
- State/activity (docked, cleaning, returning, error, charging), **battery**, charging flag.
- **Cleaning area, cleaning time, cleaning progress** (newer devices) for the current/last run; lifetime totals and clean records.
- **Consumables**: main brush, side brush, filter, strainer, dock maintenance brush time left; sensor-clean time.
- **Errors**: vacuum error and dock error codes.
- Dock: mop drying remaining time, water shortage, clean/dirty water tanks, cleaning fluid.
- **Map**: rooms, vacuum position, path, charger, no-go zones, obstacles (including obstacle photos). Fetched via cloud. HA renders through `vacuum-map-parser-roborock`.
- Volume, DnD, mop mode etc. (settings).

Privacy: the map is a floor plan of Dane's home; obstacle photos may be photos of the interior. DESIGN.md says no room names in the public repo. **Recommendation for v1: expose no map, no room names, no obstacle images.** Emit scalar readings only (state, battery, area m², duration, consumable hours-left, error code). A map would be a later, opt-in feature that stays server-side.

### 1.5 Rate limits and ToS risk

- HA docs "Known limitations": "The Roborock cloud allows a certain number of requests to its cloud, until it decides to ban your IP address." The Python package contains rate limiting (`pyrate-limiter` dependency). Triggers: reloading the integration repeatedly, frequent cloud-backed calls (e.g. current position), device offline/hibernating causing cloud fallback. Entities go unavailable when throttled.
- Issue #360 documents account/IP-level 9002 throttling lasting 16+ hours. Issue #1012/#1044 (open, Nov 2026): MQTT topic for one device silently stops receiving; fix proposed to restart the session. So expect silent stalls: the adapter needs a freshness check and a bounded restart.
- **ToS risk**: this is an unofficial client of Roborock's private API. I did **not** read Roborock's Terms of Service **[unverified]**; assume the unofficial use is not explicitly licensed. Observed enforcement is rate/IP throttling rather than documented account bans; no reports of account termination were found in the searches I ran, but absence in a quick search is weak evidence. Mitigations: local-first polling, low cloud call volume, no login retry, a long poll interval (suggest 30 s local, 5 min when the vacuum is docked/idle), and a circuit breaker with a long cooldown.
- Roborock publishes a vulnerability disclosure policy (https://global.roborock.com/pages/roborock-vulnerability-disclosure-policy), so there is a legitimate reporting channel if we find something.

### 1.6 Breakage history

- Frequent: new models/firmware regularly need library updates (almost every release is "add support for model X"/"fix V1 trait"). Issue #597 (S8 "coordinator failed to get data for the first time", 2025-11); #414 connection issues; pyrate-limiter compat break (#753, 2026-01); serialization bug #644 (open); Saros 20 map decode failure #947 (open).
- Protocol-level changes are the real risk (V1 → A01 → B01 additions, a newer Q-series variant "may fail to connect" per HA).
- Mitigation: pin the version; fixtures recorded from Dane's own model; circuit breaker; `adapter.up` shows degraded state, never raw errors.

### 1.7 Device and protocol security context

Independent research shows Roborock devices historically had weak on-device security: unsigned firmware, rootable, predictable root passwords, a cloud-triggerable reverse-SSH backdoor and debug functions (e.g. picture capture) on some models (Dennis Giese, DEF CON 29 / CyberCon 2023). Vendor said it was fixing the issues. Sources: https://dontvacuum.me/talks/CyberCon2023/AISA-cybercon-2023-dgiese-vacuum-robot.pdf and the DEF CON 29 transcript. The NVD keyword search for "roborock" returned 0 CVEs on 2026-11-19 (the API query, so absence of CVEs is not absence of problems). Takeaway: treat the vacuum as an untrusted IoT device with a camera/lidar and a vendor cloud channel; put it on an IoT VLAN with outbound limited to what it needs (HA doc: 8883 outbound; local 58867 from the sidecar). Do **not** block Roborock cloud access entirely, because the vacuum then blocks its own local API.

### 1.8 Node/TypeScript vs Python sidecar

Node/TS native: not realistic. Needs a reimplementation of the V1 binary protocol (construct-based framing, AES/CRC, MQTT credential derivation, map protobuf) that tracks a library shipping several releases a week, for a portfolio dashboard whose value is the dashboard. The protocol surface (V1 plus A01/B01) is moving. Effort ~2–3 weeks to reach parity on V1 status only, plus permanent maintenance. Not recommended.

**Small Python sidecar (recommended).** Same maintainers as HA's integration; the sidecar uses only the read-only traits.

### 1.9 Recommended architecture

```
Sector daemon (Node, loopback)  <--HTTP GET, 127.0.0.1:PORT, bearer token-->  roborock-sidecar (Python 3.11+, venv)
                                                                                |-- local TCP 58867 -> vacuum (IoT VLAN)
                                                                                '-- HTTPS + MQTT 8883 -> Roborock cloud (login, local key, fallback)
```
- Sidecar exposes **GET only** JSON: `/health`, `/status` (state, battery, charging, error code, area, duration), `/consumables`. No command routes in v1 (commands later behind the existing commands framework, default disabled, with confirm).
- Node adapter `roborock` polls the sidecar like any other HTTP adapter and applies the existing GuardedAdapter/breaker. The TS side maps JSON → Readings; zod-validates the sidecar response (the sidecar is a separate trust zone).
- Sidecar bind `127.0.0.1` only (reject `0.0.0.0`), separate unprivileged user (or systemd unit with `DynamicUser=`, `ProtectSystem=strict`, `NoNewPrivileges=yes`, `PrivateTmp`, `RestrictAddressFamilies=AF_INET AF_INET6`, `IPAddressAllow` for vacuum IP + Roborock endpoints). On the Mac: launchd + dedicated venv; no root.
- **No credentials in argv**: read env vars or a 0600 file (`credentials path via ROBOROCK_STATE_FILE`, secrets from the file or env, never `--password`/`--token` args, because argv is visible to `ps`). Sidecar-to-daemon auth: a separate bearer token from env, compared in constant time.
- Credential bootstrap is a **one-shot interactive CLI** (`roborock-login`) Dane runs locally: asks the email, emails him a code, he types it in the terminal, `user_data` is saved 0600. Never a chat paste, never on the command line. The long-running service never performs login; if the session is invalid it reports `needs_login` and stops (no retries).
- Pin: `python-roborock==7.23.2` with hashes (`pip install --require-hashes`; generate with `pip-compile --generate-hashes`), a lockfile committed, Dependabot/audit via `pip-audit` in CI.
- Logging: redact the email, duid, local key, IP, and tokens; the sidecar's logs go to journald/file with 0600.
- Fixtures: `pnpm run record roborock` style capture of sidecar responses (scrubbed), tests against a fake sidecar (existing "fake server" pattern); the Python side has its own small pytest suite with the library mocked.

Hosting: cloud-account device, but local polling is preferred, so run the sidecar **on the same LAN machine as the daemon** (Mac / future home server), not on the VPS. The VPS has no route to the vacuum (port 58867 is LAN), so it would fall back to cloud-only, increasing rate-limit exposure. (A VPS demo uses sim data.)

### 1.10 Threat model (STRIDE-lite)

| Threat | Impact | Control |
|---|---|---|
| Credential theft from disk (`user_data`, token) | Control of vacuum + account access (map, camera obstacle photos) | 0600 file, dedicated user, not in repo (gitleaks), not in argv/env dumps; revoke by re-login/delete app session |
| Sidecar port reachable from LAN | Anyone reads vacuum state | loopback bind, bearer token, config refuses non-loopback |
| Compromised dependency in the sidecar | Code exec with the account's credentials | pinned hashes, `pip-audit`, sandboxed unit, restricted egress |
| SSRF/injection via device-supplied strings (error text, names) | Dashboard XSS or log injection | map to enums/numbers; drop free text; escape in UI |
| Cloud throttle/IP ban | Loss of data, possibly of the app too | local polling, long interval, breaker, no login retry |
| Vendor cloud/ToS action | Loss of the integration | read-only, low volume, graceful degrade |
| Privacy leak via public repo/screenshots | Home layout disclosure | no map/room names/duid in fixtures; scrubber rule for `duid`, `localKey`, `rriot`, SSID, serial |
| Vacuum compromised (historic rootability) | Lateral movement | IoT VLAN; allow only needed outbound; no inbound from IoT to trusted LAN |
| Accidental physical action | Vacuum starts at night | no command routes in v1; later opt-in with confirm and audit log |

### 1.11 Effort estimate

| Task | Estimate |
|---|---|
| Python sidecar (read-only status/consumables, login CLI, health, tests) | 1.5–2 days |
| Node adapter + zod + registry + default rules (battery low, error, consumable low, stuck) + UI panel + tests with fake sidecar | 1.5–2 days |
| Hardening (systemd/launchd unit, hashes, CI audit, docs) | 0.5–1 day |
| Real-device verification by Dane | 0.5 day of his time |
| Total | **~4–5 days**; map or commands later: +2–3 days each |

### 1.12 What Dane must provide (never in chat)

- Roborock account email and region (US/EU/RU/CN) known to him; the app must show the vacuum paired. Typed into the sidecar's local login prompt, followed by the emailed code. Nothing is sent to us.
- Vacuum's LAN IP (DHCP reservation recommended); confirm that port 58867 is reachable from the Mac (`nc -vz IP 58867`).
- Model name (e.g. S8 / Qrevo / Q-series) — this decides V1 vs B01 support; share only the marketing model, not the serial/duid.
- Choice of the host (Mac or home server) and Python 3.11+.
- Confirmation that the vacuum may stay on its current VLAN/SSID.

### 1.13 Go/No-go: **GO (conditional)**

Conditions: read-only v1, no map, sidecar loopback-only with credentials from 0600 file/env, no automatic login retry, pinned+hashed deps, breaker, Dane approves ToS-gray-area use of the unofficial API. Stop and re-evaluate if: Roborock account is throttled/banned, the model is an unsupported B01 variant, or the library goes unmaintained (no release in 90 days).

---

## 2. Moorebot Scout

### 2.1 Facts and evidence

| Item | Value | Source |
|---|---|---|
| Vendor source | `Pilot-Labs-Dev/Scout-open-source`, **MIT**, commit `c599c1a906d6919640cf11b2d6adb30d08b100d2`, last push **2023-08-16** (vendor effectively dormant). Says the comms layer is deliberately not open-sourced "for security reasons". | https://github.com/Pilot-Labs-Dev/Scout-open-source |
| OS/stack | Linux ("linaro-alip" hostname) with **ROS 1 Melodic**; code name "Roller Eye" | same + https://github.com/cmontella/moorebot-scout |
| Third-party driver | `cmontella/moorebot-scout` (Rust, Apache-2.0), `v0.3.1` (2026-10-28), HEAD `4b0d54e0283f6fe7c39d1195cffd77908414cd84`, 3 stars, single maintainer, **not** affiliated with Moorebot | https://github.com/cmontella/moorebot-scout |
| Other community | `MarkVLK/auto-scout` (rooted Scout with added LiDAR; uses SSH + key-only root), `kingardor/noir-rover` (GPL-3.0), several small controller scripts | search results above |
| CVEs | NVD keyword search "moorebot": **0 results** (2026-11-19). No published security research or advisory found in my searches. Absence of CVEs reflects absence of scrutiny, not safety. | https://services.nvd.nist.gov/rest/json/cves/2.0?keywordSearch=moorebot |

### 2.2 Interfaces

| Interface | Finding | Source |
|---|---|---|
| **ROS 1 master, TCP 11311** | Primary and real data path. XML-RPC master plus TCPROS direct connections to node ports (high random ports). **No authentication, no encryption**; anyone who can reach it can subscribe and publish (including `/cmd_vel`). The community driver's own docs: "ROS 1 does not authenticate publishers"; "do not place it on an ordinary household LAN or forward ports 11311 or 22 to the internet". | https://github.com/cmontella/moorebot-scout/releases ; getting-started.md v0.1.1 |
| ROS hostname quirk | Robot advertises as `linaro-alip`; TCPROS callbacks need the subscriber to be routable and resolvable both ways (auto-scout notes bidirectional name resolution). Needs ROS master reachable and the robot able to connect back to the subscriber host. | getting-started.md; MarkVLK/auto-scout checklist |
| **SSH, TCP 22** | Default `linaro` / `linaro` credentials documented in a classroom archive (public); "Firmware and classroom configuration may differ" **[unverified on Dane's firmware]**. The upstream guide says to change them. Scout's `linaro` user can `sudo su -` per the auto-scout notes, so default creds equal root on the device. | getting-started.md v0.1.1; auto-scout checklist |
| **Wi-Fi AP mode** | Factory SSID `robot_scout_xxxxxx`, default password `r0123456` (printed in the manual). Anyone near the robot can join if never changed. | https://cdn.robotshop.com/media/M/Mbt/RB-Mbt-04/pdf/moorebot-scout-ai-powered-autonomous-mobile-robot-open-box-user-manual.pdf |
| **rosbridge WebSocket 9090** | **Not a stock Scout interface.** I found it only in third-party setups that run rosbridge themselves (e.g. `sandraschi/robotics-mcp` Docker setup). There is no evidence the Scout firmware ships rosbridge **[unverified; check `ss -ltn` on a rooted robot or nmap]**. Do not assume 9090 exists; if someone enables it, it is another unauthenticated surface. | https://github.com/sandraschi/robotics-mcp/blob/master/docs/software/ROS1_LOCAL_SETUP.md |
| **MQTT** | Not found in vendor source or docs. The app has a cloud/"IoT mode" (manual: "accessed from the internet via a secured Peer-to-Peer connection"); the cloud/comms layer is closed source. Treat as cloud phone-home of unknown content. Includes `cloud_cmd_send` and `upgrader_cmd_send` services in the ROS API. | manual PDF; Scout-open-source `roller_eye/srv/` |
| **Firmware / app** | Moorebot Scout app (iOS/Android) is the supported client; firmware updates via app/cloud; dormant vendor repo (2023-08) suggests little ongoing security patching **[unverified]**. UART available on the back (per vendor README). | https://apps.apple.com/us/app/moorebot-scout/id1578410337 ; vendor README |
| **Services (ROS API)** | Unauthenticated services incl. `wifi_add_ssid_key`, `wifi_switch_*`, `record_*`, `rtmp_start`, `nav_*`, `sys_get_userid`, `upgrader_cmd_send`, `cloud_cmd_send`, `getOdom`, `system_event`, `programming_*` (run user programs). These are control-plane calls on an open master. | https://github.com/Pilot-Labs-Dev/Scout-open-source/tree/c599c1a906d6919640cf11b2d6adb30d08b100d2/roller_eye/srv |

### 2.3 Safe read-only telemetry

Subscriptions (topics seen in vendor README and in the Rust driver): 
- Battery/charge: `/SensorNode/simple_battery_status` (`roller_eye/status`). Percent/charging encoding **[unverified; message fields not fully inspected, `status.msg` in the vendor repo has only constants at the top, so confirm the field layout on the device]**.
- IMU `/SensorNode/imu`, ToF range `/SensorNode/tof`, light `/SensorNode/light`.
- Odometry: service `getOdom` (x, y, yaw, cov): a **service call**, not a subscribe, but read-only in nature. Exposes position inside the home, so treat as sensitive (coarse "moved/not moved" only).
- Wi-Fi mode `wifi_get_mode` (service; int8 mode). SSID/RSSI exposure: not confirmed **[unverified]**. Temperature: no topic found in what I inspected **[unverified]**.
- `/CoreNode/going_home_status` (seen in auto-scout notes) for docking state.
- **Excluded**: `/CoreNode/h264`, `/CoreNode/jpg`, `/CoreNode/aac` (camera/audio), record/rtmp services, any publisher (`/cmd_vel`), `wifi_add_ssid_key`, `sys_get_userid` (account identifier), all `nav_*`, `programming_*`, `upgrader_*`, `cloud_cmd_send`.

Constraint: a ROS subscriber in the daemon is not read-only in the protocol sense. Registering with the master (`registerSubscriber`) is a write to the master's table, and the TCPROS handshake runs both ways. Any subscriber library can also publish. A TS ROS1 client (`rosnodejs`, `roslibjs` via rosbridge) is a large trust surface; I did not vet them. In practice read-only has to be enforced by a **gateway** process with a whitelist.

### 2.4 Is exposing it to the dashboard safe?

**Not as is.** Reasons: (1) unauthenticated control plane reachable by anyone on the same segment, including a camera and microphone; (2) public default SSH credentials with a passwordless-sudo path to root and a public default AP password; (3) closed, dormant comms layer, unknown cloud behaviour; (4) the dashboard daemon would have to hold a path (TCPROS callbacks, name resolution) that requires the robot to initiate connections back to it, which makes a firewall rule from the trusted LAN to the IoT VLAN bidirectional; (5) the telemetry value is low (battery, a few sensors). The risk/benefit ratio is poor.

### 2.5 Hardening required before any integration

1. Put the Scout on an isolated **IoT VLAN/SSID** with no route to trusted LAN, no inbound from the internet; block 22/11311 from everything but the gateway host. UniFi (Dane has it): network + firewall rule, "Isolate Network", allow gateway → 11311/22 only, and return TCPROS traffic from the robot to the gateway only (stateful).
2. Change the Wi-Fi AP password (default `r0123456`) and **change the `linaro` password** or disable password SSH in favor of keys (requires SSH access; do it once from the VLAN, then disable SSH again if not needed) **[confirm the default creds on his firmware first]**.
3. Block Scout's internet egress unless the app's cloud mode is needed (mDNS/cloud for the phone app may break; acceptable trade-off, Dane decides).
4. Disable rosbridge/other optional services if present; run `nmap -p-` from the VLAN to enumerate (Dane runs, shares only the port list).
5. Run a dedicated **gateway** (not the main daemon) that only subscribes to the whitelisted topics and publishes nothing; the daemon talks to the gateway over loopback HTTP, as with the Roborock sidecar. Scout stays off the daemon's network.
6. Keep the camera off the dashboard permanently (design decision, consistent with privacy rules).

### 2.6 Recommended architecture (only if hardening passes)

```
Scout (IoT VLAN) <--ROS1 11311 + TCPROS, firewall: gateway only--> scout-gateway (Rust driver or small ROS1 client, whitelist, no publishers)
                                                                     |  127.0.0.1 HTTP GET, bearer token
                                                                     v
                                                              Sector daemon (adapter `moorebot`)
```
Gateway choice: either (a) wrap `cmontella/moorebot-scout` v0.3.1 pinned by commit (Apache-2.0, one maintainer, 3 stars, `rosrust` transport has "known transport and dependency risks" per its SECURITY notes, so audit before use) or (b) a ~200-line Python `rospy` script on a Pi/NUC inside the IoT VLAN that exposes a JSON snapshot. Option (b) puts the ROS stack in a throwaway box, which keeps ROS off the main machine. Either way: no publishers, no services except `getOdom`/`wifi_get_mode`, a topic allow-list in code, and a test proving no other topics are subscribed.

### 2.7 Threat model

| Threat | Impact | Control |
|---|---|---|
| Anyone on the segment publishes `/cmd_vel` or calls services | Robot moves, records audio/video, changes Wi-Fi, "upgrade" | VLAN isolation; firewall; gateway has no publish/call paths except whitelisted reads |
| Default creds (SSH, AP) | Root on a device with mic and camera inside the house | Change both; disable SSH when not in use |
| Scout used as pivot into the LAN | Lateral movement | No route IoT→LAN; no inbound from the robot except TCPROS callbacks to the gateway |
| Malicious/malformed ROS messages hitting the gateway's parser | RCE/DoS in gateway | size limits (driver caps media 16 MiB), skip media topics entirely, run unprivileged, reject unknown types |
| Cloud/app phone-home | Privacy | Egress block (Dane's call) |
| Dormant vendor | Unpatched flaws | Accept: IoT VLAN is the mitigation |
| Odometry/IMU leaking home layout/occupancy | Privacy | coarse booleans only; no coordinates in public fixtures |

### 2.8 Effort estimate

| Task | Estimate |
|---|---|
| Network isolation + creds change (Dane, UniFi + SSH) | 1–2 h of Dane's time |
| Device recon (topic list, `status` field layout, battery encoding, nmap) with Dane running commands | 0.5 day |
| Gateway + tests with a fake ROS master | 2–3 days |
| Adapter, rules (battery low, offline), UI | 1–1.5 days |
| Total | **~4–5 days** after the recon, for a battery/online tile. Poor return. |

### 2.9 What Dane must provide (never in chat)

- Scout's IP (or reservation) and which VLAN it's on; keep MAC/serial private.
- Confirmation he has changed the SSH password and AP password (do not tell us the new values; store them in a password manager).
- Output of `nmap -p- <scout-ip>` (ports only) and `rostopic list` / `rosservice list` from the gateway host, after redacting the user ID and MAC.
- Which gateway host runs the ROS client (Pi/NUC/Mac).
- A decision on blocking cloud egress.

### 2.10 Go/No-go: **NO-GO now; conditional GO later**

Do not connect the Scout to the dashboard network or add an adapter now. Conditions to flip to GO: isolated VLAN, defaults changed, gateway with a topic allow-list and no publishers, Dane accepts the low value (battery/online/sensors). If Dane doesn't care about Scout telemetry, the zero-effort option is: leave the Scout isolated and out of Sector 001. Revisit if Moorebot ships signed firmware/auth or the community gateway matures.

---

## 3. What to build next

1. **Roborock read-only sidecar + adapter** (4–5 days). Highest value (daily-use device; consumables/error alerts feed the rules engine), maintained dependency, contained risk.
2. Scout: **do not build.** Deliver the hardening checklist (§2.5) to Dane as a home-network task; revisit after recon.
3. Prerequisite for both: add a generic "sidecar" pattern to ADAPTERS.md (loopback HTTP + bearer token + zod-validated response + no argv secrets) so the Roborock sidecar and any future gateway share it.

## 4. Sources

- python-roborock: https://github.com/Python-roborock/python-roborock (tag v7.23.2, commit 109f433556e3c30c08eae34dbb2549f516509967), https://pypi.org/project/python-roborock/, issues #360, #1012, #1044, #597, #947
- Home Assistant Roborock docs: https://www.home-assistant.io/integrations/roborock/ ; manifest: https://github.com/home-assistant/core/blob/dev/homeassistant/components/roborock/manifest.json
- Roborock security research: https://dontvacuum.me/talks/CyberCon2023/AISA-cybercon-2023-dgiese-vacuum-robot.pdf ; DEF CON 29 talk transcript at media.defcon.org; Roborock VDP https://global.roborock.com/pages/roborock-vulnerability-disclosure-policy
- Moorebot vendor source: https://github.com/Pilot-Labs-Dev/Scout-open-source (c599c1a906d6919640cf11b2d6adb30d08b100d2, MIT)
- Rust driver and docs: https://github.com/cmontella/moorebot-scout (4b0d54e0283f6fe7c39d1195cffd77908414cd84, Apache-2.0), docs/getting-started.md at v0.1.1
- Community: https://github.com/MarkVLK/auto-scout ; https://github.com/sandraschi/robotics-mcp
- Manual: https://cdn.robotshop.com/media/M/Mbt/RB-Mbt-04/pdf/moorebot-scout-ai-powered-autonomous-mobile-robot-open-box-user-manual.pdf
- NVD queries: `keywordSearch=moorebot` and `keywordSearch=roborock` (0 results each, 2026-11-19)

## 5. Open questions / not verified

- Roborock ToS text (not read); Dane's vacuum model/protocol (V1 vs B01).
- Scout: whether firmware exposes rosbridge 9090 or MQTT; default SSH creds on his unit; battery message layout; any temperature/Wi-Fi RSSI topic.
- Whether a ROS1 TS client is safe/maintained (not evaluated).
