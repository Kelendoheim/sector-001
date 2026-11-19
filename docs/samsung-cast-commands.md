# Samsung TV and Cast commands

Opt-in, physical, confirmed and audited through the [command framework](commands.md). With no `commands` block, or `enabled: false`, the adapters declare no commands at all (tested: `adapter.commands` is `undefined`, so a read-only config is read-only by construction, not just by policy).

**Status:** written and tested against fake servers only (a fake TLS WebSocket TV, a fake UDP Wake-on-LAN listener, a fake TLS CastV2 receiver). Nothing has run on real hardware.

## Samsung TV (`kind: samsung-tv`)

| Command | Params | Does |
|---|---|---|
| `tv.key` | `{key}`: one of `power volup voldown mute home return up down left right enter play pause stop chup chdown source` | Sends the matching `KEY_*` (e.g. `volup` -> `KEY_VOLUP`). Anything else is rejected by the schema. |
| `tv.volume` | `{direction: up\|down, steps: 1-10 (default 1)}` | Sends `KEY_VOLUP`/`KEY_VOLDOWN` `steps` times on one connection, 120 ms apart. |
| `tv.power-on` | `{}` | Wake-on-LAN magic packet (UDP, port 9, broadcast) to the configured `mac`. |
| `tv.power-off` | `{}` | `KEY_POWER`. Note KEY_POWER toggles on some firmware; it is not "power on" for a TV in standby that is awake. |

All are `physical: true` (always confirm), risk `medium` except `tv.volume` (`low`).

Config (`config/config.yaml`; secrets only via `.env`):
```yaml
- { id: tv, kind: samsung-tv, host: 192.168.1.60, token: "${SAMSUNG_TV_TOKEN}", mac: "AA:BB:CC:DD:EE:FF", insecureTls: true,
    commands: { enabled: true, allow: [tv.key, tv.volume, tv.power-on, tv.power-off] } }
```
Optional: `caFile` (pin the TV cert instead of `insecureTls`), `controlPort` (8002), `broadcast` (255.255.255.255), `wolPort` (9). Enabling commands without `token` fails at startup with an actionable message.

### Pairing (Dane does this once)
1. TV: Settings > General > Network > Expert Settings: turn on *Power On with Mobile* (needed for Wake-on-LAN and standby reachability), and note the Wi-Fi/Ethernet MAC for `mac`.
2. `pnpm run tv-pair 192.168.1.60 --insecure`, then accept the on-screen prompt within 60 s.
3. It prints `SAMSUNG_TV_TOKEN=...` once. Put that line in the Mac's gitignored `.env`. The daemon never stores or logs it; audit sanitising masks it, and the adapter's errors are fixed strings that never contain it.

### Wire details (researched Nov 2026)
- `wss://<tv>:8002/api/v2/channels/samsung.remote.control?name=<base64 app name>&token=<token>`; the TV presents a self-signed certificate (CN=SmartViewSDK), and `perMessageDeflate` must be off. First connect without a token shows the Allow prompt; the approved `ms.channel.connect` event carries `data.token`; later connections with it show no prompt. A stale token yields `ms.channel.unauthorized`.
- Key frame: `{"method":"ms.remote.control","params":{"Cmd":"Click","DataOfCmd":"KEY_VOLUP","Option":"false","TypeOfRemote":"SendRemoteKey"}}`.
- Sources: [toyz0/samsung-remote server.js](https://github.com/toyz0/samsung-remote/blob/main/server.js), [elgeniskogen/SamsungTizenTVLocal API_NOTES](https://github.com/elgeniskogen/SamsungTizenTVLocal/blob/main/docs/API_NOTES.md), [PepperDash Samsung Tizen plugin](https://www.nuget.org/packages/PepperDash.Essentials.Plugins.Samsung.TizenWebsocket/1.0.0-upnp-soap-control.1).
- Not independently verified on a TV here; `KEY_SOURCE` and `KEY_POWER` behaviour varies by model/firmware.

### Errors
Fixed text only: `TV unreachable...`, `TV certificate is not trusted...`, `TV refused the pairing token...`, `TV did not answer in time`, `TV closed the connection`. Raw socket/server text, URLs and tokens are never returned.

## Cast (`kind: cast`)

| Command | Params | Does |
|---|---|---|
| `cast.set-volume` | `{device, level: 0-1}` | `SET_VOLUME {volume:{level}}` on `urn:x-cast:com.google.cast.receiver` to `receiver-0`. Device-global volume. |
| `cast.mute` | `{device, muted: bool}` | `SET_VOLUME {volume:{muted}}`. |
| `cast.stop` | `{device}` | `GET_STATUS`, then `STOP {sessionId}` for the running app; "nothing was running" if idle. |

`device` must be one of the configured labels, with unsafe characters replaced by `-` (`Living room` -> `Living-room`, same as the metric key). `physical: true`, risk `low`.

```yaml
- { id: cast, kind: cast, devices: [{ host: 192.168.1.50, label: Living room }],
    commands: { enabled: true, allow: [cast.set-volume, cast.mute, cast.stop] } }
```
Optional per device: `controlPort` (8009).

### Feasibility verdict: implemented (`adapters/castv2.ts`, ~150 lines, no new deps)
CastV2 is a 4-byte big-endian length followed by a protobuf `CastMessage` (fields: protocol_version, source_id, destination_id, namespace, payload_type, payload_utf8, payload_binary) over TLS on 8009. Only varints and length-delimited strings are involved, so a hand-written encoder/decoder is small. The encoder output is byte-compared against `google.protobuf` serialisation of the same schema (test), and the decoder handles multi-byte lengths, split TCP frames, oversize and truncated input. Each command opens a short session: TLS, `tp.connection CONNECT` to `receiver-0`, request with a `requestId`, wait for the reply carrying that id, close. Heartbeat `PING` from the device is answered with `PONG`.
- Sources: [castv2 protocol description](https://github.com/cast-web/protocol), [karmsheel REVERSE_ENGINEERING.md](https://github.com/karmsheel/google-home/blob/36917f2220f29142bf6e829df47d403b0d621ab4/docs/REVERSE_ENGINEERING.md), [gcast PROTOCOL.md](https://docs.rs/crate/gcast/latest/source/PROTOCOL.md).
- **Security note:** Cast devices present certificates signed by Google's private peer CA, so the TLS layer is not verified (`rejectUnauthorized: false`) and `tp.deviceauth` is not performed: the device is not authenticated. Only volume/mute/stop messages are sent and no secrets, but anyone able to impersonate the IP on your LAN could receive them. LAN-only.
- Open risks: devices that need `deviceauth` before accepting commands (not seen in the references, untested); Nest/Google Home groups (speaker groups) may route volume differently; `cast.stop` stops the app, it does not power anything off.
