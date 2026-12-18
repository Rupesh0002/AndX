import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Opaque history cursor: base64url(JSON payload) "." base64url(HMAC-SHA256).
 * Payload binds: version, account scope, chain+contract namespace, snapshot identity (block number+hash)
 * and the ordering boundary (blockNumber, txIndex, logIndex) of the last item returned.
 * The HMAC stops clients forging a boundary/snapshot; it is integrity, not secrecy (all data is public).
 * Cursors do not expire by time; they are invalidated only when their snapshot block leaves the canonical chain
 * (409 CURSOR_REORG) or its header has been pruned (also 409 CURSOR_REORG - documented).
 */
export interface CursorPayload {
  v: 1; a: string; ch: number; c: string;
  sn: string; sh: string;            // snapshot block number (decimal string) + hash
  b: [string, number, number];       // boundary: blockNumber, transactionIndex, logIndex
}

const b64 = (b: Buffer) => b.toString("base64url");

export function encodeCursor(p: CursorPayload, secret: string): string {
  const body = b64(Buffer.from(JSON.stringify(p)));
  return `${body}.${b64(createHmac("sha256", secret).update(body).digest())}`;
}

export class BadCursor extends Error {}

export function decodeCursor(raw: string, secret: string, scope: { a: string; ch: number; c: string }): CursorPayload {
  if (raw.length > 600) throw new BadCursor("too long");
  const parts = raw.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw new BadCursor("shape");
  const mac = createHmac("sha256", secret).update(parts[0]).digest();
  let given: Buffer;
  try { given = Buffer.from(parts[1], "base64url"); } catch { throw new BadCursor("encoding"); }
  if (given.length !== mac.length || !timingSafeEqual(given, mac)) throw new BadCursor("signature");
  let p: CursorPayload;
  try { p = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")); } catch { throw new BadCursor("json"); }
  const ok = p && p.v === 1 && typeof p.a === "string" && typeof p.c === "string" && Number.isInteger(p.ch) &&
    /^\d{1,18}$/.test(p.sn) && /^0x[0-9a-f]{64}$/.test(p.sh) && Array.isArray(p.b) && p.b.length === 3 &&
    /^\d{1,18}$/.test(p.b[0]) && Number.isInteger(p.b[1]) && p.b[1] >= 0 && Number.isInteger(p.b[2]) && p.b[2] >= 0;
  if (!ok) throw new BadCursor("fields");
  if (p.a !== scope.a || p.ch !== scope.ch || p.c !== scope.c) throw new BadCursor("scope"); // account/namespace scoped
  return p;
}
