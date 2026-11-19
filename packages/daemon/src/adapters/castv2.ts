import tls from "node:tls";
import { randomInt } from "node:crypto";

/**
 * Minimal CastV2 client: 4-byte big-endian length + protobuf CastMessage over TLS (port 8009). No dependencies.
 * Protocol reference: https://github.com/thibauts/node-castv2 (protocol description) and Google's cast_channel.proto.
 * CastMessage: 1 protocol_version(varint,0) 2 source_id 3 destination_id 4 namespace (strings) 5 payload_type(varint 0=STRING 1=BINARY)
 * 6 payload_utf8 7 payload_binary.
 */
export interface CastMessage { source: string; destination: string; namespace: string; payload: string; binary?: boolean }

export const NS = {
  connection: "urn:x-cast:com.google.cast.tp.connection",
  heartbeat: "urn:x-cast:com.google.cast.tp.heartbeat",
  receiver: "urn:x-cast:com.google.cast.receiver",
} as const;

const MAX_FRAME = 1024 * 1024;

function varint(n: number): Buffer {
  const out: number[] = [];
  let v = n;
  while (v > 0x7f) { out.push((v & 0x7f) | 0x80); v = Math.floor(v / 128); }
  out.push(v);
  return Buffer.from(out);
}
const str = (field: number, s: string) => { const b = Buffer.from(s, "utf8"); return Buffer.concat([varint((field << 3) | 2), varint(b.length), b]); };

export function encodeCastMessage(m: CastMessage): Buffer {
  const body = Buffer.concat([
    Buffer.from([0x08, 0x00]), str(2, m.source), str(3, m.destination), str(4, m.namespace),
    Buffer.from([0x28, m.binary ? 1 : 0]), m.binary ? Buffer.concat([varint((7 << 3) | 2), varint(Buffer.byteLength(m.payload)), Buffer.from(m.payload)]) : str(6, m.payload),
  ]);
  const len = Buffer.alloc(4); len.writeUInt32BE(body.length);
  return Buffer.concat([len, body]);
}

function readVarint(b: Buffer, pos: number): [number, number] {
  let r = 0, mul = 1;
  for (let i = 0; i < 10; i++) {
    if (pos >= b.length) throw new Error("truncated varint");
    const c = b[pos++]!;
    r += (c & 0x7f) * mul; mul *= 128;
    if (!(c & 0x80)) return [r, pos];
  }
  throw new Error("varint too long");
}

/** Decodes a CastMessage body (no length prefix). Unknown fields are skipped. Throws on malformed input. */
export function decodeCastMessage(b: Buffer): CastMessage {
  const m: CastMessage = { source: "", destination: "", namespace: "", payload: "" };
  let pos = 0;
  while (pos < b.length) {
    let tag: number; [tag, pos] = readVarint(b, pos);
    const field = Math.floor(tag / 8), wire = tag & 7;
    if (wire === 0) { let v: number; [v, pos] = readVarint(b, pos); if (field === 5) m.binary = v === 1; }
    else if (wire === 2) {
      let len: number; [len, pos] = readVarint(b, pos);
      if (pos + len > b.length) throw new Error("truncated field");
      const s = b.subarray(pos, pos + len).toString("utf8"); pos += len;
      if (field === 2) m.source = s; else if (field === 3) m.destination = s; else if (field === 4) m.namespace = s; else if (field === 6 || field === 7) m.payload = s;
    } else if (wire === 1) pos += 8; else if (wire === 5) pos += 4; else throw new Error("unsupported wire type");
  }
  return m;
}

/** Splits a TCP stream into CastMessages. Throws on an oversized or malformed frame. */
export class FrameReader {
  private buf = Buffer.alloc(0);
  push(chunk: Buffer): CastMessage[] {
    this.buf = Buffer.concat([this.buf, chunk]);
    const out: CastMessage[] = [];
    while (this.buf.length >= 4) {
      const n = this.buf.readUInt32BE(0);
      if (n > MAX_FRAME) throw new Error("frame too large");
      if (this.buf.length < 4 + n) break;
      out.push(decodeCastMessage(this.buf.subarray(4, 4 + n)));
      this.buf = this.buf.subarray(4 + n);
    }
    return out;
  }
}

export interface CastSessionOptions { host: string; port: number; timeoutMs: number }
export type CastFailure = "unreachable" | "timeout" | "closed" | "protocol";
export class CastError extends Error { constructor(readonly kind: CastFailure) { super(kind); } }

/** A short-lived sender session on one device: connect, virtual-connect to receiver-0, request/response, close. */
export class CastSession {
  private sock!: tls.TLSSocket;
  private readonly reader = new FrameReader();
  private waiters: Array<(m: CastMessage) => void> = [];
  private failure?: CastError;
  private onFail: Array<(e: CastError) => void> = [];
  private reqId = randomInt(1, 1_000_000);
  private readonly sender = "sender-0";

  static async open(o: CastSessionOptions): Promise<CastSession> {
    const s = new CastSession(o);
    await s.connect();
    return s;
  }
  private constructor(private readonly o: CastSessionOptions) {}

  private connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      // Cast devices present a per-device certificate that chains to Google's private peer CA, which cannot be verified from outside.
      // The channel therefore does not authenticate the device (no tp.deviceauth); only volume/stop messages travel over it, no secrets.
      const sock = tls.connect({ host: this.o.host, port: this.o.port, rejectUnauthorized: false, servername: undefined as unknown as string });
      this.sock = sock;
      const timer = setTimeout(() => { fail(new CastError("timeout")); }, this.o.timeoutMs);
      const fail = (e: CastError) => {
        if (!this.failure) { this.failure = e; this.onFail.splice(0).forEach((f) => f(e)); }
        clearTimeout(timer); sock.destroy(); reject(e);
      };
      sock.once("secureConnect", () => { clearTimeout(timer); resolve(); });
      sock.on("error", () => fail(new CastError("unreachable")));
      sock.on("close", () => fail(new CastError("closed")));
      sock.on("data", (d) => {
        let msgs: CastMessage[];
        try { msgs = this.reader.push(d); } catch { fail(new CastError("protocol")); return; }
        for (const m of msgs) {
          if (m.namespace === NS.heartbeat && /"PING"/.test(m.payload)) { this.send(NS.heartbeat, '{"type":"PONG"}', m.source); continue; }
          this.waiters.slice().forEach((w) => w(m));
        }
      });
    });
  }

  send(namespace: string, payload: string, destination = "receiver-0"): void {
    this.sock.write(encodeCastMessage({ source: this.sender, destination, namespace, payload }));
  }
  /** Opens the virtual connection to the platform receiver; required before any receiver-namespace request. */
  virtualConnect(destination = "receiver-0"): void { this.send(NS.connection, JSON.stringify({ type: "CONNECT" }), destination); }

  /** Sends a receiver request and resolves with the parsed reply carrying the same requestId. */
  request(payload: Record<string, unknown>, namespace: string = NS.receiver, destination = "receiver-0"): Promise<Record<string, unknown>> {
    const requestId = ++this.reqId;
    return new Promise((resolve, reject) => {
      if (this.failure) return reject(this.failure);
      const timer = setTimeout(() => done(() => reject(new CastError("timeout"))), this.o.timeoutMs);
      const done = (fn: () => void) => { clearTimeout(timer); this.waiters = this.waiters.filter((w) => w !== w0); this.onFail = this.onFail.filter((f) => f !== f0); fn(); };
      const w0 = (m: CastMessage) => {
        if (m.namespace !== namespace) return;
        let j: Record<string, unknown>; try { j = JSON.parse(m.payload); } catch { return; }
        if (j.requestId === requestId) done(() => resolve(j));
      };
      const f0 = (e: CastError) => done(() => reject(e));
      this.waiters.push(w0); this.onFail.push(f0);
      this.send(namespace, JSON.stringify({ ...payload, requestId }), destination);
    });
  }

  close(): void { this.failure ??= new CastError("closed"); this.sock?.destroy(); }
}
