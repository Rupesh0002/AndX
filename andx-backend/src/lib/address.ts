import { isAddress } from "viem";
/**
 * Valid 20-byte hex address -> lowercase, else null.
 * Accepts all-lowercase or all-uppercase hex, or mixed case ONLY with a correct EIP-55 checksum
 * (a mixed-case string with a bad checksum is a typo signal and is rejected).
 */
export function normalizeAddress(a: unknown): string | null {
  if (typeof a !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(a)) return null;
  const body = a.slice(2);
  const mixed = /[a-f]/.test(body) && /[A-F]/.test(body);
  if (mixed && !isAddress(a, { strict: true })) return null;
  return a.toLowerCase();
}
