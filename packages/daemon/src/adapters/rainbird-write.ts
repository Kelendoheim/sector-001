/**
 * Rain Bird LNK WRITE opcodes (the only place they exist; the read-only adapter file contains none).
 * Source: pyrainbird (allenporter/pyrainbird) `pyrainbird/resources/sipcommands.yaml` for opcodes, response codes and request
 * lengths, `pyrainbird/rainbird.py` `encode_command` for the payload layout, and `tests/test_rainbird.py` TestSequence.test_encode for vectors:
 *   RainDelaySetRequest        0x37  length 3  -> "37" + %04X days          vector "37000F" (15 days)
 *   ManuallyRunStationRequest  0x39  length 4  -> "39" + %04X zone + %02X minutes   vector "39000612" (zone 6, 18 min)
 *   StopIrrigationRequest      0x40  length 1  -> "40"                      vector "40"
 *   success reply: AcknowledgeResponse "01" + command echo (e.g. "0106"); failure: NotAcknowledgeResponse "00" + echo + NAK code.
 * (ManuallyRunProgram 0x38, TestStations 0x3A, AdvanceStation 0x42 exist in pyrainbird; this adapter deliberately does not implement them.)
 * LIMITATION: untested on real hardware; checked against pyrainbird's source/vectors and a fake LNK server only.
 */
const hex = (n: number, digits: number) => n.toString(16).toUpperCase().padStart(digits, "0");

export interface WriteQuery { cmd: () => string; opcode: string; resp: "01"; len: number }

export function runStationQuery(zone: number, minutes: number): WriteQuery {
  if (!Number.isInteger(zone) || zone < 1 || zone > 0xFFFF) throw new RangeError("zone out of range");
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 255) throw new RangeError("minutes out of range");
  return { cmd: () => "39" + hex(zone, 4) + hex(minutes, 2), opcode: "39", resp: "01", len: 4 };
}
export function stopQuery(): WriteQuery { return { cmd: () => "40", opcode: "40", resp: "01", len: 1 }; }
export function rainDelayQuery(days: number): WriteQuery {
  if (!Number.isInteger(days) || days < 0 || days > 0xFFFF) throw new RangeError("days out of range");
  return { cmd: () => "37" + hex(days, 4), opcode: "37", resp: "01", len: 3 };
}
