# Rain Bird (LNK) adapter

Local LNK/LNK2 protocol, ported from [pyrainbird](https://github.com/allenporter/pyrainbird). **Not yet tested on real hardware**: verified only against pyrainbird's source and test vectors and a fake LNK server.

## Read-only by default
Polling uses five status opcodes (02 model, 03 stations, 3F active, 36 rain delay, 3E rain sensor). Write opcodes live in `adapters/rainbird-write.ts`, and the adapter declares no commands unless `commands.enabled: true`. A test asserts no write opcode is sent without it.

## Commands (opt-in)
All are `physical: true`, need the UI confirm step, and must be in `commands.allow`.

| Command | Params | Risk | irrigation | Opcode |
|---|---|---|---|---|
| `sprinkler.run-zone` | `zone` 1..N, `minutes` 1..max | high | **true** | `39` ManuallyRunStationRequest |
| `sprinkler.stop` | none | low | false | `40` StopIrrigationRequest |
| `sprinkler.rain-delay` | `days` 0..14 (0 clears) | medium | false | `37` RainDelaySetRequest |

- `zone` is checked against the controller's own station mask (cmd `03`) at run time, so a zone it does not report is refused before anything is sent. The schema caps zone at 128.
- `maxRunMinutes` (default 15, hard cap 60, config validated) and `minuteBudget` (default 45 min per trailing hour) are adapter config keys.
- Debounce: a second `run-zone` within 60 s of the previous start is refused. Budget: a run that would push requested minutes in the last hour over `minuteBudget` is refused. Stop and rain-delay are never gated by these. Calls are serialized, so two concurrent runs cannot both pass.
- After a write the adapter requires an acknowledgement (`01` + opcode echo; `00` is a NACK), waits ~1 s, re-polls active stations (`3F`) up to 3 times and reports actual state, e.g. `zone 3 running for 10 min`, `all zones stopped`. An acked run that never shows active is reported as failed.
- Errors are fixed text. Controller text, host and password are never echoed.
- Automation: `sprinkler.run-zone` is `irrigation: true`, so a rule needs `allowAutomation: true` **and** `allowIrrigation: true`; `stop` and `rain-delay` need only `allowAutomation`. See [commands.md](commands.md).

## Protocol sources
From `pyrainbird/resources/sipcommands.yaml` (main) and `tests/test_rainbird.py` `TestSequence.test_encode`:

| Request | Opcode | Length | Layout | pyrainbird vector | Response |
|---|---|---|---|---|---|
| RainDelaySetRequest | 0x37 | 3 | `37` + days as 4 hex | `37000F` (15) | `01` ack |
| ManuallyRunProgramRequest | 0x38 | 2 | not implemented here | `3811` | `01` |
| ManuallyRunStationRequest | 0x39 | 4 | `39` + zone 4 hex + minutes 2 hex | `39000612` (zone 6, 18 min) | `01` |
| TestStationsRequest | 0x3A | 2 | not implemented here | `3A17` | `01` |
| StopIrrigationRequest | 0x40 | 1 | `40` | `40` | `01` |
| AdvanceStationRequest | 0x42 | 2 | not implemented here | `4208` | `01` |

`AcknowledgeResponse` = `01` + command echo; `NotAcknowledgeResponse` = `00` + echo + NAK code (`tests/testdata/ack.yaml`). pyrainbird's `irrigate_zone` also checks the model's max manual run; this adapter relies on its own 1..60 cap and the controller's NACK.

## Cross-checked vs only written
- Cross-checked against pyrainbird source: opcodes, byte layouts and ack codes (vectors reproduced in tests).
- Only written: the real controller's behaviour (timing of the active-state update, NAK codes, per-model limits, whether 0x39 zones above one page work). The fake server was written from the same source, so it cannot catch a shared misreading.
