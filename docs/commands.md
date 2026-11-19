# Commands (M5 framework)

Adapters can declare commands. Nothing runs unless the operator opts in per adapter, and every run goes through a confirm step and an append-only audit log. Shipped: the framework, two harmless `sim` commands, and opt-in commands for Hue ([hue.md](hue.md)), Nanoleaf ([nanoleaf.md](nanoleaf.md)), Samsung TV and Cast ([samsung-cast-commands.md](samsung-cast-commands.md)) and Rain Bird ([rainbird.md](rainbird.md)).

## Declaring a command (core)
```ts
interface CommandSpec { name; description; paramsSchema: ZodType; physical: boolean; risk: "low"|"medium"|"high"; irrigation?: boolean; paramsDescriptor?: ParamsDescriptor }
interface Adapter { ...; commands?: Record<string, CommandSpec>; execute?(name, params): Promise<{ ok: boolean; message?: string }> }
```
`execute` only receives params that already passed `paramsSchema`. `paramsDescriptor` is optional and display-only: when absent, `describeParams(paramsSchema)` (core, built on zod v4 `z.toJSONSchema`) derives it. Use an explicit one only if the derived form is poor. Mark anything that moves or switches something real `physical: true`; mark watering `irrigation: true`.

## Config (per adapter, default off)
```yaml
audit: { path: data/audit.log, maxBytes: 5242880, keep: 5 }   # gitignored; created 0600; rotated by size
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
| `GET /api/commands` | | `{commands:[{adapter,command,description,physical,risk,allowed,params}]}` (enabled adapters only; `params` is the form descriptor, see below) |
| `POST /api/commands/propose` | `{adapter, command, params?}` | `{id, summary, expiresAt, requiresConfirm, paramsHash, status, result?}` |
| `POST /api/commands/:id/confirm` | `{paramsHash?}` | `{id, status:"executed"\|"failed", result:{ok,message?}, replayed?}` |
| `POST /api/commands/:id/reject` | | `{id, status:"rejected"}` |
| `GET /api/audit?limit=N` | | `{entries:[...]}` newest first, N clamped 1..500 (default 50) |

Errors are `{error, message?}`: 503 `store_unavailable` (the proposal could not be persisted; nothing ran), 400 `bad_request`/`invalid_params`/`params_immutable`, 401, 403, 404 `unknown_*`, 409 `params_mismatch`/`not_pending`, 410 `expired`, 429, 503 `commands_unavailable`.

Guarantees: proposals live 60 s and survive a daemon restart (see Durable proposals); params are validated, deep-frozen and hashed at propose time, and confirm refuses a body containing `params`; a proposal executes at most once (a second confirm returns the stored result with `replayed: true`, a concurrent one waits for the same run); policy is re-checked at confirm; adapter errors are reported as `command failed` (raw text can echo URLs/tokens); execution has a 10 s timeout.

## Audit log
JSONL, one line per `propose`, `confirm`, `reject`, `expire`, `execute` (result), including denials, plus `audit.integrity` and `proposal.restore` system events:
`{"ts":..,"event":"execute","adapter":"sim","command":"set-load","outcome":"ok","actor":"ab12cd34","id":"...","params":{...},"prev":"<hex>","h":"<hex>"}`.
`actor` is the first 8 hex of SHA-256(token), `rule:<id>` for automation, or `system`. Params are sanitized before writing: keys that look secret (pass, token, key, secret, auth, cred, cookie...) become `[redacted]`, known secret values are masked anywhere in a string, strings are cut at 200 chars. The file is created 0600 (and tightened to 0600 if found looser) and only opened for append.

### Hash chain
- `prev` is the SHA-256 (hex) of the **previous line's full text**, including its own `prev` and `h`; the first record ever written uses a fixed genesis constant. `h` is the SHA-256 of that record's own text without `h`, so a line edited in place fails on its own.
- `AUDIT_HMAC_KEY` (env, not config): when set, both hashes are HMAC-SHA256 with that key. Verification then needs the same key. Changing or adding the key mid-life makes older records fail verification; start a new log file when you do.
- Rotation: when the live file reaches `audit.maxBytes` (default 5 MB) it is renamed to `audit.log.1` (older ones shift up, `audit.log.<keep>` is deleted; default keep 5). The new file's first record carries the hash of the last line of `audit.log.1`, so the chain continues across files. All files stay 0600.
- A log that predates the chain is accepted: the unchained prefix is counted as `legacy`, and the first chained record links to the last legacy line.
- Verify: `pnpm run bridge audit-verify [path]` (default: the configured path; reads rotated files too; honours `AUDIT_HMAC_KEY`). Exit 0 = intact, 1 = broken (prints file and line and reason), 2 = a path you named does not exist. The same check runs at daemon start: a broken chain logs a warning, writes one `audit.integrity` entry (`broken:<file>:<line>:<reason>`, not repeated on every restart for the same break) and the daemon **still starts**.
- If the oldest retained file was rotated away, its first record cannot be tied to genesis; verification reports `partial` and checks everything from there on.

**What this does and does not give you.** A hash chain with no external anchor detects accidental damage and naive tampering: an edited line, a deleted, inserted or reordered line, a removed block in the middle, a missing rotated file. It does **not** detect removal of the newest records (the chain just ends sooner), and anyone who can write the log files can recompute every hash and rewrite the whole chain, unless `AUDIT_HMAC_KEY` is set and the attacker cannot read it. With HMAC the key must live somewhere the attacker cannot read (it sits in the daemon's environment, so a compromise of the daemon user still defeats it). For stronger guarantees copy the latest `h` somewhere else periodically (another host, an append-only store, a printed note) and compare it after the fact. Both limits are pinned by tests.

## Durable proposals
Pending proposals are kept in `proposals.json` next to the audit log (`data/`, 0600, atomic temp-file-and-rename writes): id, adapter, command, frozen params, `paramsHash`, actor, `expiresAt`, status, summary and any result.
- **Restart:** pending proposals still inside their 60 s window can be confirmed after the restart. Those past `expiresAt` are marked `expired` and audited once. Finished ones (`executed`, `failed`, `rejected`, `expired`) are kept for 10 minutes after expiry so a repeated confirm replays the stored result.
- **Executed at most once, across restarts:** the `executing` status is written to disk *before* the adapter is called. If that write fails, nothing runs (503 `store_unavailable`). If the process dies mid-call, the restart marks the proposal `failed` (`interrupted`, audited) and never runs it again; you cannot know whether the device acted, so check it by hand and propose again if needed.
- **Integrity at restore:** params must still hash to `paramsHash`, and pending ones must still satisfy the command's current schema, be declared by the adapter, and pass the policy gate again at confirm. Anything else is refused and audited as `proposal.restore`. A file that cannot be parsed is moved to `proposals.json.corrupt-<ts>` and startup continues. The file is not authenticated: someone who can write `data/` could forge a proposal with a matching hash, but it still has to pass the schema, the allow-list and a token-authenticated confirm within its expiry.
- If you construct `CommandService` without a `store` it stays in-memory (as before).

## Params form
`GET /api/commands` includes `params` per command: `{type:"object", properties:{name:{type:"string"|"number"|"integer"|"boolean", enum?, minimum?, maximum?, minLength?, maxLength?, format?:"uuid", description?}}, required:[...], supported, hasRules}`. Only those keys are exposed (no defaults, patterns or other schema content), at most 24 properties, 64 enum values, 200-char descriptions and 8 KB per descriptor. Schemas with unions, arrays, nesting or more than the bounds come back `supported:false` and the UI offers raw JSON only. `hasRules:true` means the schema has cross-field checks (for example "exactly one of id or roomName") that the form cannot show; the daemon decides.

## WebSocket
`{type:"command", event:"proposed"|"executed"|"rejected"|"expired", id, adapter, command, summary?, ok?, at}`. No params, no result text.

## Automation
A rule may carry `command: {adapter, command, params?}`. It runs when the rule fires only if ALL hold: `allowAutomation: true` on the rule; the adapter has `commands.enabled` and the command in `allow`; if the command is `irrigation`, the rule also has `allowIrrigation: true`. Rate limits apply. Automation skips the human confirm (that is what `allowAutomation` means), is audited as `rule:<id>`, and denials are audited too. Automation can run physical commands if the operator explicitly opts in per rule; irrigation needs the extra flag.

## UI
`CommandPanel` lists commands. A command with no parameters goes straight to `CommandConfirm`; others open `ParamsForm` (new component, generated from `params`): a labelled control per field (range slider for required bounded numbers, number, text, select for enums and booleans, text for UUIDs), constraints in a hint linked with `aria-describedby`, errors linked the same way with `aria-invalid`, focus moved to the first invalid field, Enter submits. A collapsed "Advanced: raw JSON" box is the fallback (and the only input when `supported` is false or the daemon is older); once edited it replaces the form values. Client validation (`lib/params.ts`) mirrors the constraints for quick feedback; the daemon re-validates and its refusal is shown in an alert with the form left open. Confirm is `CommandConfirm`, an accessible modal (role=dialog, aria-modal, focus starts on Cancel, Tab trapped, Esc cancels, focus restored, 60 s countdown, confirm disabled when expired). Cancel sends a reject. `AuditLog` lists recent entries. Both render nothing when the daemon has no enabled commands.

## Known gaps
No per-user identity (one shared token). The audit chain detects accidental and naive tampering only (see above): no external anchor, and tail truncation is invisible. Proposal state is a plain JSON file, not authenticated. The params form covers flat objects of strings, numbers, booleans and enums; anything else is raw JSON. Cross-field rules are enforced only by the daemon.
