import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Rain Bird LNK/LNK2 local protocol framing, ported from pyrainbird (encryption.py).
 * Wire format of both request and response bodies (POST /stick, application/octet-stream):
 *   sha256(plaintext) [32] | iv [16] | AES-256-CBC(key = sha256(password), zero-padded plaintext)
 * Note: despite the name "password", the key is a plain SHA-256 of it (no PBKDF2 in this protocol).
 */
const BLOCK = 16;
const HEADER = 48;

const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest();

export class RainbirdCryptoError extends Error {}

export function encrypt(plaintext: string, password: string, iv: Buffer = randomBytes(BLOCK)): Buffer {
  const data = Buffer.from(plaintext, "utf8");
  const padded = Buffer.concat([data, Buffer.alloc((BLOCK - (data.length % BLOCK)) % BLOCK)]);
  const c = createCipheriv("aes-256-cbc", sha256(password), iv);
  c.setAutoPadding(false);
  return Buffer.concat([sha256(data), iv, c.update(padded), c.final()]);
}

/** Decrypts and verifies the embedded digest. Throws RainbirdCryptoError on a malformed frame or a wrong password. */
export function decrypt(frame: Buffer, password: string): string {
  if (frame.length < HEADER + BLOCK || (frame.length - HEADER) % BLOCK !== 0) throw new RainbirdCryptoError("invalid encrypted payload length");
  const d = createDecipheriv("aes-256-cbc", sha256(password), frame.subarray(32, 48));
  d.setAutoPadding(false);
  const raw = Buffer.concat([d.update(frame.subarray(HEADER)), d.final()]);
  const strip = (b: Buffer, bytes: number[]) => { let n = b.length; while (n > 0 && bytes.includes(b[n - 1]!)) n--; return b.subarray(0, n); };
  const want = frame.subarray(0, 32);
  const ok = [raw, strip(raw, [0]), strip(raw, [0, 0x10])].some((c) => timingSafeEqual(sha256(c), want));
  if (!ok) throw new RainbirdCryptoError("invalid encrypted payload digest");
  return strip(strip(strip(raw, [0x10]), [0x0a]), [0]).toString("utf8").trimEnd();
}

/** JSON-RPC request in the exact text layout pyrainbird sends (Python json.dumps spacing). */
export function buildRequest(id: number, method: string, params: { data: string; length: number }): string {
  return `{"id": ${id}, "jsonrpc": "2.0", "method": ${JSON.stringify(method)}, "params": {"data": ${JSON.stringify(params.data)}, "length": ${params.length}}}`;
}
