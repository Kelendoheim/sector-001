# Philips Hue (read-only by default; opt-in commands)

Local bridge API v2 (`https://<bridge>/clip/v2/resource/...`) plus the SSE event stream (`/eventstream/clip/v2`).
**Read-only by default:** unless the adapter's `commands.enabled` is `true`, it declares no commands, `execute` throws before any I/O, and the only requests are GET (a test asserts this). Commands are described below.
Status: built and tested against a fake HTTPS+SSE bridge only; not yet run on a real bridge (`bridge doctor` is the first real check).

## Setup
1. Give the bridge a DHCP reservation.
2. Press the bridge's link button, then within 30 s create an application key yourself (`POST /api` with `{"devicetype":"sector-001#lab","generateclientkey":true}`; the response's `username` is the key). Put it in the gitignored `.env` as `HUE_APP_KEY`. The key is never written to config, logs or readings.
3. Pin the bridge certificate (a real bridge presents a leaf signed by Signify's private CA, so the adapter pins the exact certificate by SHA-256 rather than chaining it; a different certificate is refused before any request is sent) (`pnpm run pin-cert <host>`, compare the fingerprint) and set `caFile`. `insecureTls: true` exists as a last resort.
4. Add the adapter block from `config/config.example.yaml`, then run `pnpm run doctor`.

## Metrics
- `hue.lights.{total,on,unreachable}`; `hue.light.<name>.reachable`
- `hue.room.<name>.{lights_total,lights_on,lights_unreachable,brightness_avg}` and the same for `hue.zone.<name>`. `lights_on` counts lights that are on and reachable; `brightness_avg` averages those (0 when none).
- `hue.sensor.<name>.{temperature_c,motion}`, `hue.device.<name>.battery_pct`

Names are your own room/device names made metric-safe (`[A-Za-z0-9_-]`); duplicates get a short id suffix.

## Behaviour
- `poll()` does a full REST sync (`intervalMs`). `subscribe()` syncs, then applies stream events and emits only changed readings; on a dropped stream it reconnects with exponential backoff and resyncs. Error text is never emitted.
- Response bodies are capped (4 MiB; command responses 64 KiB), the SSE buffer at 1 MiB.

## Commands (opt-in)
Enabled per adapter in config (see `docs/commands.md`): `commands: { enabled: true, allow: [light.set, group.set, scene.activate], rateLimit: { perMinute: 20 } }`. All three are `physical: true`, so each needs a human confirm and is audited. Params are strict (unknown keys rejected).

| Command | Params | Risk | Bridge call |
|---|---|---|---|
| `light.set` | `{ id? : uuid, roomName? : string, on?: boolean, brightness?: 0-100, colorTemp?: 153-500 (mirek) }` exactly one of `id`/`roomName`, at least one change | low | `PUT /clip/v2/resource/light/<id>` (one per light; a room fans out to at most 10 lights) |
| `group.set` | `{ id: uuid, on?: boolean, brightness?: 0-100 }` id is a grouped_light, or a room/zone id (resolved to its grouped_light) | medium | `PUT /clip/v2/resource/grouped_light/<id>` |
| `scene.activate` | `{ sceneId: uuid }` | medium | `PUT /clip/v2/resource/scene/<id>` with `{recall:{action:"active"}}` |

Safety: ids must match the UUID pattern **and** appear in the adapter's last synced resource set (unknown ids are refused without a request; the set is fetched on first use if no poll has run). `colorTemp` is checked against the light's own mirek range. Requests use the same pinned TLS agent, the key only in the `hue-application-key` header, an 8 s timeout and a 64 KiB response cap. Failures map to fixed messages (`bridge rejected the application key`, `bridge refused the change`, `bridge unreachable`, ...); server text, the key and the address are never returned. When commands are enabled the adapter also syncs `grouped_light` and `scene` lists (extra GETs).

Gaps: not run on a real bridge; no automatic readings refresh after a command (the SSE stream or next poll reflects it; the daemon only polls today); `roomName` matches the room's exact name or its metric-safe form; no colour (xy) or effects; scene recall does not check the scene belongs to a given room.

## Alerts
`hue-battery-low` (< 20 %, clears at >= 30 %) and `hue-light-unreachable` (2 min, clears when reachable). A light switched off at the wall reads as unreachable.

## Gaps
- The daemon runner currently drives adapters with `poll()` only; wiring `subscribe()` into `main.ts` is not done (it would touch a shared file). Polling works on its own.
- Not verified on real hardware; the newer `*_report` and older shapes of motion/temperature are both handled from docs only.

## Rate limits (HTTP 429)
A bridge answers 429 to bursts. A sync issues its GETs one at a time (150 ms apart, `requestSpacingMs`), overlapping callers share one sync, and a 429 is retried once after the bridge's `Retry-After` (capped at 5 s, `maxRetryWaitMs`). A persistent 429 surfaces as a fixed-text error and the circuit breaker backs off. Do not run `pnpm run doctor` repeatedly while the daemon is running: both poll the same bridge.
