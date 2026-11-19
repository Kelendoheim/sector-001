# Commands (M5 framework)

Adapters can declare commands. Nothing runs unless the operator opts in per adapter, and every run goes through a confirm step and an append-only audit log. Shipped: the framework, two harmless `sim` commands, and opt-in commands for Hue ([hue.md](hue.md)), Nanoleaf ([nanoleaf.md](nanoleaf.md)), Samsung TV and Cast ([samsung-cast-commands.md](samsung-cast-commands.md)) and Rain Bird ([rainbird.md](rainbird.md)).

## Declaring a command (core)
```ts
interface CommandSpec { name; description; paramsSchema: ZodType; physical: boolean; risk: "low"|"medium"|"high"; irrigation?: boolean }
interface Adapter { ...; commands?: Record<string, CommandSpec>; execute?(name, params): Promise<{ ok: boolean; message?: string }> }
```
`execute` only receives params that already passed `paramsSchema`. Mark anything that moves or switches something real `physical: true`; mark watering `irrigation: true`.

## Config (per adapter, default off)
```yaml
audit: { path: data/audit.log }          # gitignored; created 0600
adapters:
  - id: sim
    kind: sim
    commands: { enabled: false, allow: [ping, set-load], rateLimit: { perMinute: 10 }, autoConfirm: false }
```
- `enabled: false` (default) or no `commands` block: every command is refused (403 `commands_disabled`).
- A command must also be in `allow` (403 `not_allowed`).
- `rateLimit.perMinute` counts proposals per adapter over a sliding 60 s (429 `rate_limited`).
- `autoConfirm: true` skips the confirm step only for commands that are `physical: false` AND `risk: low`. Physical commands always confirm.
- Demo mode: commands run only on adapters of kind `sim` (403 `demo_sim_only`). Live mode requires the server token (the daemon refuses to start the routes without one).

## API (all routes need the token: `Authorization: Bearer <token>` or `?token=`)
| Route | Body | Success |
|---|---|---|
| `GET /api/commands` | | `{commands:[{adapter,command,description,physical,risk,allowed}]}` (enabled adapters only) |
| `POST /api/commands/propose` | `{adapter, command, params?}` | `{id, summary, expiresAt, requiresConfirm, paramsHash, status, result?}` |
| `POST /api/commands/:id/confirm` | `{paramsHash?}` | `{id, status:"executed"\|"failed", result:{ok,message?}, replayed?}` |
| `POST /api/commands/:id/reject` | | `{id, status:"rejected"}` |
| `GET /api/audit?limit=N` | | `{entries:[...]}` newest first, N clamped 1..500 (default 50) |

Errors are `{error, message?}`: 400 `bad_request`/`invalid_params`/`params_immutable`, 401, 403, 404 `unknown_*`, 409 `params_mismatch`/`not_pending`, 410 `expired`, 429, 503 `commands_unavailable`.

Guarantees: proposals live 60 s; params are validated, deep-frozen and hashed at propose time, and confirm refuses a body containing `params`; a proposal executes at most once (a second confirm returns the stored result with `replayed: true`, a concurrent one waits for the same run); policy is re-checked at confirm; adapter errors are reported as `command failed` (raw text can echo URLs/tokens); execution has a 10 s timeout.

## Audit log
JSONL, one line per `propose`, `confirm`, `reject`, `expire`, `execute` (result), including denials:
`{"ts":..,"event":"execute","adapter":"sim","command":"set-load","outcome":"ok","actor":"ab12cd34","id":"...","params":{...}}`.
`actor` is the first 8 hex of SHA-256(token), or `rule:<id>` for automation. Params are sanitized before writing: keys that look secret (pass, token, key, secret, auth, cred, cookie...) become `[redacted]`, known secret values (server token and secret-ish adapter config and env values) are masked anywhere in a string, strings are cut at 200 chars. The file is only opened for append. Rotate it externally if it grows.

## WebSocket
`{type:"command", event:"proposed"|"executed"|"rejected"|"expired", id, adapter, command, summary?, ok?, at}`. No params, no result text.

## Automation
A rule may carry `command: {adapter, command, params?}`. It runs when the rule fires only if ALL hold: `allowAutomation: true` on the rule; the adapter has `commands.enabled` and the command in `allow`; if the command is `irrigation`, the rule also has `allowIrrigation: true`. Rate limits apply. Automation skips the human confirm (that is what `allowAutomation` means), is audited as `rule:<id>`, and denials are audited too. Automation can run physical commands if the operator explicitly opts in per rule; irrigation needs the extra flag.

## UI
`CommandPanel` (propose buttons + JSON params box) opens `CommandConfirm`, an accessible modal (role=dialog, aria-modal, focus starts on Cancel, Tab trapped, Esc cancels, focus restored, 60 s countdown, confirm disabled when expired). Cancel sends a reject. `AuditLog` lists recent entries. Both render nothing when the daemon has no enabled commands.

## Known gaps
No per-user identity (one shared token); the audit log has no hash chain, so it is tamper-evident only via file permissions; proposals are in memory (a daemon restart drops pending ones, which is safe); the UI params box is raw JSON.
