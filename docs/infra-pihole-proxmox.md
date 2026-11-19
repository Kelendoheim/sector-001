# Pi-hole and Proxmox VE adapters

Both are read-only, run behind `GuardedAdapter` (timeout, circuit breaker, `adapter.up`), and never emit raw error text. Tested against fake local servers only; real hardware is untested.

## Pi-hole (`kind: pihole`)
- **v6 (default):** `POST /api/auth {password}` gives a session id, sent as the `sid` header on `GET /api/stats/summary` and `GET /api/dns/blocking`. The session is reused until shortly before it expires, re-created once on a 401, and released with `DELETE /api/auth` on close. Omit `password` only if the Pi-hole has none. Use an app password if 2FA is on.
- **v5 legacy:** `apiVersion: 5` + `token` (Settings > API) reads `GET /admin/api.php?summaryRaw&auth=<token>`. The token travels in the query string (a v5 limitation), so use it on a trusted LAN only.
- Emits: `pihole.queries_today`, `blocked_today`, `blocked_pct`, `blocking` (bool), `gravity_domains`, `clients.active`, `clients.total`. No client names, IPs or query domains are requested for output.
- `http://` is allowed (Pi-hole's default on a LAN); for `https://` with a self-signed cert use `caFile` (preferred) or `insecureTls`.

## Proxmox VE (`kind: proxmox`)
- `Authorization: PVEAPIToken=USER@REALM!TOKENID=SECRET`; create a token with role **PVEAuditor** on `/` (privilege separation on). `tokenSecret` comes from `${ENV}` only; https only.
- Calls: `GET /api2/json/nodes`, `/nodes/{node}/status`, `/cluster/resources?type=vm` and `?type=storage`.
- Emits: `proxmox.nodes.online|offline`, `proxmox.node.<n>.state|cpu.used_pct|memory.used_pct|uptime_s`, `proxmox.guests.running|stopped`, `proxmox.guest.<name>.state` (`running|stopped|gone`; templates skipped; duplicate names get `-<vmid>`), `proxmox.storage.<name>.used_pct` (max across nodes for shared storage).
- Port 8006 uses a self-signed cert: `pnpm run bridge pin-cert <host> 8006`, then `caFile:`.

## Alert rules (default pack)
| id | fires | clears |
|---|---|---|
| `proxmox-storage-high` | storage > 90% | < 85% |
| `proxmox-node-down` | node `down` for 30 s | node `up` |
| `pihole-blocking-off` | blocking disabled for 10 min | blocking enabled |

## UI
`components/PiholePanel.tsx`, `components/ProxmoxPanel.tsx`, selectors in `lib/infra.ts`; each hides when its adapter has reported nothing.
