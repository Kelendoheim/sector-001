# Nanoleaf (read-only by default; opt-in commands)

Local OpenAPI of Nanoleaf Light Panels / Shapes / Canvas / Lines / Elements: plain HTTP on port 16021 under `/api/v1/<auth_token>/`.
**Read-only by default:** unless `commands.enabled` is `true`, the adapter declares no commands, `execute` throws before any I/O, `send()` refuses PUT, and the only request is `GET /api/v1/<token>/` (a test asserts no non-GET is sent).
Status: built and tested against a fake local controller only; not run on real hardware.

## Setup (you do this yourself; the token never goes in chat or config)
1. Give the controller a DHCP reservation.
2. Hold the power button 5-7 s until the LED flashes, then within 30 s run `curl -X POST http://<ip>:16021/api/v1/new`. The response `{"auth_token": "..."}` is the token.
3. Put it in the gitignored `.env` as `NANOLEAF_TOKEN`. The adapter block is in `config/config.example.yaml`.

## Transport and token handling
There is no TLS: the token is part of the URL path and crosses your LAN in clear text. Anyone who can sniff that segment can control the panels, so keep the controller on a trusted network/VLAN. The adapter never logs URLs, never puts the token, host, serial or firmware in readings, errors or command results, and validates the token as `[A-Za-z0-9]{8,64}` (so it cannot inject path segments).

## Metrics
`nanoleaf.online` (false when the controller does not answer: connect error or timeout), `nanoleaf.on`, `nanoleaf.brightness` (%), `nanoleaf.ct` (K), `nanoleaf.effect` (current effect name), `nanoleaf.panels` (count). The breaker adds `adapter.up`; a rejected token or invalid reply throws, so `adapter.up` goes false (and the generic `adapter-down` alert applies) while `nanoleaf.online` is simply omitted.

## Commands (opt-in)
`commands: { enabled: true, allow: [nanoleaf.set, nanoleaf.effect], rateLimit: { perMinute: 20 } }` (see [commands.md](commands.md)). Both are `physical: true`, risk low, confirmed and audited. Params are strict.

| Command | Params | Controller call |
|---|---|---|
| `nanoleaf.set` | `{ on?: boolean, brightness?: 0-100, colorTemp?: 1200-6500 (K) }`, at least one | `PUT /api/v1/<token>/state` with `{on:{value}, brightness:{value}, ct:{value}}` |
| `nanoleaf.effect` | `{ name: string }` | `PUT /api/v1/<token>/effects` with `{select: name}` |

`colorTemp` is also checked against the device's own `state.ct.min/max`; `name` must be in the `effects.effectsList` from the last `GET` (fetched on first use if no poll has run). Refused requests send nothing. Failures map to fixed messages (`controller rejected the auth token`, `controller refused the change`, `controller unreachable`, `controller timed out`, ...). Server text is never returned. Timeout 8 s, response cap 1 MiB (PUT 16 KiB).

## Alert
`nanoleaf-offline`: `nanoleaf.online == false` for 5 min (caution); clears on the first `true`. Hysteresis comes from the 5 min hold plus an explicit clear condition.

## UI
`NanoleafPanel` (Ambient panels) shows status, brightness, colour temperature, effect and panel count; renders nothing until the adapter reports. Switching uses the generic command panel.

## Sources
- Nanoleaf, API Quick Start Guide: https://support.nanoleaf.me/hc/en-us/articles/41105798500628-API-Quick-Start-Guide (pairing, port 16021, `/state`, token in path)
- Nanoleaf Open API Documentation (Confluence): https://nanoleaf.atlassian.net/wiki/spaces/nlapid/pages/2296381472/Nanoleaf+Matter+WiFi+Essentials+Open+API+Documentation (204 on PUT, `/effects` select)
- Mirror of the original Light Panels OpenAPI doc (state, effects, panelLayout): https://gist.github.com/dennishn/ae06bf574748727bcce5127394a8ba43

## Gaps
- Not verified on hardware. Field shapes (`state.ct.min/max`, `effects.effectsList`, `panelLayout.layout.numPanels`) are from the docs/mirror; the Matter/WiFi Essentials docs differ slightly, and unknown shapes just omit readings.
- Hue/saturation and colour modes are not exposed; no automatic readings refresh after a command (next poll shows it).
- No streaming (UDP/touch events), no `firmware` metric (kept off readings on purpose); `firmware-reachable` is expressed as `nanoleaf.online` plus `adapter.up`.
