# Philips Hue (read-only)

Local bridge API v2 (`https://<bridge>/clip/v2/resource/...`) plus the SSE event stream (`/eventstream/clip/v2`).
**Read-only:** the adapter only issues GET requests; there is no code path that switches, dims or recolours a light.
Status: built and tested against a fake HTTPS+SSE bridge only; not yet run on a real bridge (`bridge doctor` is the first real check).

## Setup
1. Give the bridge a DHCP reservation.
2. Press the bridge's link button, then within 30 s create an application key yourself (`POST /api` with `{"devicetype":"sector-001#lab","generateclientkey":true}`; the response's `username` is the key). Put it in the gitignored `.env` as `HUE_APP_KEY`. The key is never written to config, logs or readings.
3. Pin the bridge certificate (`pnpm run pin-cert <host>`, compare the fingerprint) and set `caFile`. `insecureTls: true` exists as a last resort.
4. Add the adapter block from `config/config.example.yaml`, then run `pnpm run doctor`.

## Metrics
- `hue.lights.{total,on,unreachable}`; `hue.light.<name>.reachable`
- `hue.room.<name>.{lights_total,lights_on,lights_unreachable,brightness_avg}` and the same for `hue.zone.<name>`. `lights_on` counts lights that are on and reachable; `brightness_avg` averages those (0 when none).
- `hue.sensor.<name>.{temperature_c,motion}`, `hue.device.<name>.battery_pct`

Names are your own room/device names made metric-safe (`[A-Za-z0-9_-]`); duplicates get a short id suffix.

## Behaviour
- `poll()` does a full REST sync (`intervalMs`). `subscribe()` syncs, then applies stream events and emits only changed readings; on a dropped stream it reconnects with exponential backoff and resyncs. Error text is never emitted.
- Response bodies are capped (4 MiB), the SSE buffer at 1 MiB.

## Alerts
`hue-battery-low` (< 20 %, clears at >= 30 %) and `hue-light-unreachable` (2 min, clears when reachable). A light switched off at the wall reads as unreachable.

## Gaps
- The daemon runner currently drives adapters with `poll()` only; wiring `subscribe()` into `main.ts` is not done (it would touch a shared file). Polling works on its own.
- Not verified on real hardware; the newer `*_report` and older shapes of motion/temperature are both handled from docs only.
