/**
 * Money is bigint wei in code and decimal strings on the wire. Number is never used for amounts.
 */
const DECIMALS = 18;

/** "1.5" -> 1500000000000000000n. Returns null for anything that isn't a plain positive decimal with <=18 places. */
export function parseEtherStrict(input: string): bigint | null {
  const s = input.trim();
  if (!/^\d+(\.\d{1,18})?$/.test(s) && !/^\.\d{1,18}$/.test(s)) return null;
  const [i = "0", f = ""] = s.split(".");
  return BigInt(i === "" ? "0" : i) * 10n ** BigInt(DECIMALS) + BigInt(f.padEnd(DECIMALS, "0"));
}

/** wei decimal string/bigint -> "1.234" (trims trailing zeros). Exact for values > 2^53. */
export function formatWei(wei: bigint | string, maxDecimals = 6): string {
  const v = typeof wei === "bigint" ? wei : BigInt(wei);
  const base = 10n ** BigInt(DECIMALS);
  const whole = v / base;
  let frac = (v % base).toString().padStart(DECIMALS, "0").slice(0, maxDecimals).replace(/0+$/, "");
  if (frac === "" && v % base !== 0n && maxDecimals < DECIMALS) frac = "0".repeat(maxDecimals - 1) + "1"; // never display a non-zero balance as 0
  return frac ? `${whole}.${frac}` : `${whole}`;
}
export const isHexAddress = (a: string) => /^0x[0-9a-fA-F]{40}$/.test(a);
