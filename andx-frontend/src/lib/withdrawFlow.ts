import type { Hex } from "viem";

/**
 * Pure state machine for one withdrawal attempt. Every state carries the `epoch` of the wallet
 * session (account+chain) it was created in. When the wallet account or chain changes the epoch
 * is bumped and ALL outstanding state is dropped; late async results from an old epoch are ignored.
 *
 * Confirmation policy (see README/REPORT):
 *   included   = receipt.status === success, seen once                 -> "Included, awaiting reconciliation"
 *   reconciled = indexer's indexedBlock >= receipt block AND its history contains this tx under the SAME blockHash
 *   settled    = reconciled AND >= CONFIRMATIONS blocks on top          -> "Settled (N confirmations)"  (still not "final")
 *   A reorg that drops the tx from history after inclusion moves it to `reorged`.
 */
export const CONFIRMATIONS = 2;

export type Flow =
  | { s: "idle" }
  | { s: "reviewing"; epoch: number; recipient: string; amountWei: bigint }
  | { s: "signing"; epoch: number; recipient: string; amountWei: bigint }
  | { s: "rejected"; epoch: number; message: string }
  | { s: "signed"; epoch: number; recipient: string; amountWei: bigint; nonce: bigint; deadline: bigint; signature: Hex }
  | { s: "submitting"; epoch: number; recipient: string; amountWei: bigint }
  | { s: "pending"; epoch: number; hash: Hex; recipient: string; amountWei: bigint }
  | { s: "reverted"; epoch: number; hash: Hex; blockNumber: bigint }
  | { s: "included"; epoch: number; hash: Hex; blockNumber: bigint; blockHash: Hex }
  | { s: "reconciled"; epoch: number; hash: Hex; blockNumber: bigint; blockHash: Hex; confirmations: number }
  | { s: "settled"; epoch: number; hash: Hex; blockNumber: bigint; blockHash: Hex; confirmations: number }
  | { s: "reorged"; epoch: number; hash: Hex }
  | { s: "failed"; epoch: number; message: string };

export type Action =
  | { t: "review"; epoch: number; recipient: string; amountWei: bigint }
  | { t: "sign"; epoch: number }
  | { t: "signed"; epoch: number; nonce: bigint; deadline: bigint; signature: Hex }
  | { t: "rejected"; epoch: number; message: string }
  | { t: "submit"; epoch: number }
  | { t: "sent"; epoch: number; hash: Hex }
  | { t: "receipt"; epoch: number; status: "success" | "reverted"; blockNumber: bigint; blockHash: Hex }
  | { t: "indexed"; epoch: number; indexedBlock: number; txInHistory: { blockHash: string } | null; head: number }
  | { t: "fail"; epoch: number; message: string }
  | { t: "reset" };

const epochOf = (f: Flow): number | null => (f.s === "idle" ? null : f.epoch);

export function flowReducer(f: Flow, a: Action): Flow {
  if (a.t === "reset") return { s: "idle" };
  // Stale async continuation from a previous wallet session: ignore it completely.
  if (a.t !== "review" && epochOf(f) !== a.epoch) return f;
  switch (a.t) {
    case "review": return { s: "reviewing", epoch: a.epoch, recipient: a.recipient, amountWei: a.amountWei };
    case "sign": return f.s === "reviewing" ? { s: "signing", epoch: f.epoch, recipient: f.recipient, amountWei: f.amountWei } : f;
    case "rejected": return f.s === "signing" || f.s === "submitting" ? { s: "rejected", epoch: f.epoch, message: a.message } : f;
    case "signed": return f.s === "signing" ? { s: "signed", epoch: f.epoch, recipient: f.recipient, amountWei: f.amountWei, nonce: a.nonce, deadline: a.deadline, signature: a.signature } : f;
    case "submit": return f.s === "signed" ? { s: "submitting", epoch: f.epoch, recipient: f.recipient, amountWei: f.amountWei } : f;
    case "sent": return f.s === "submitting" ? { s: "pending", epoch: f.epoch, hash: a.hash, recipient: f.recipient, amountWei: f.amountWei } : f;
    case "receipt":
      if (f.s !== "pending") return f;
      // A transaction hash alone is NOT success: status must be 'success' in the receipt.
      return a.status === "success" ? { s: "included", epoch: f.epoch, hash: f.hash, blockNumber: a.blockNumber, blockHash: a.blockHash } : { s: "reverted", epoch: f.epoch, hash: f.hash, blockNumber: a.blockNumber };
    case "indexed": {
      if (f.s !== "included" && f.s !== "reconciled" && f.s !== "settled") return f;
      const confirmations = Math.max(0, a.head - Number(f.blockNumber) + 1);
      const reconciled = a.indexedBlock >= Number(f.blockNumber) && a.txInHistory && a.txInHistory.blockHash === f.blockHash;
      if (a.indexedBlock >= Number(f.blockNumber) && !a.txInHistory) return { s: "reorged", epoch: f.epoch, hash: f.hash }; // indexer is past it, tx is not canonical
      if (a.indexedBlock >= Number(f.blockNumber) && a.txInHistory && a.txInHistory.blockHash !== f.blockHash) return { s: "reorged", epoch: f.epoch, hash: f.hash };
      if (!reconciled) return f;
      return confirmations >= CONFIRMATIONS
        ? { s: "settled", epoch: f.epoch, hash: f.hash, blockNumber: f.blockNumber, blockHash: f.blockHash, confirmations }
        : { s: "reconciled", epoch: f.epoch, hash: f.hash, blockNumber: f.blockNumber, blockHash: f.blockHash, confirmations };
    }
    case "fail": return f.s === "idle" ? f : { s: "failed", epoch: f.epoch, message: a.message };
  }
}

/** Human-safe error classification for wallet/RPC errors (never renders raw provider objects). */
export function classifyError(e: unknown): { kind: "rejected" | "wrong_chain" | "insufficient_funds" | "other"; message: string } {
  const err = e as { code?: number; name?: string; shortMessage?: string; message?: string };
  const msg = String(err?.shortMessage ?? err?.message ?? "unknown error").split("\n")[0]!.slice(0, 200);
  if (err?.code === 4001 || /user (rejected|denied)|rejected the request/i.test(msg)) return { kind: "rejected", message: "You rejected the request in your wallet." };
  if (err?.code === 4902 || /chain/i.test(msg) && /mismatch|does not match|wrong/i.test(msg)) return { kind: "wrong_chain", message: msg };
  if (/insufficient funds/i.test(msg)) return { kind: "insufficient_funds", message: "Insufficient funds for gas." };
  return { kind: "other", message: msg };
}
