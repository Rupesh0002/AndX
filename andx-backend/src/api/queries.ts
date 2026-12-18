import type pg from "pg";
import { withTx } from "../db/pool.js";

export interface AccountView {
  address: string; balanceWei: string; nonce: string; indexedBlock: string; indexedHash: string; chainHead: string; stale: boolean;
  staleReason: string | null; synthetic: boolean;
}
export interface HistoryItem {
  id: string; kind: "deposit" | "withdrawal"; owner: string; recipient: string | null; amountWei: string; nonce: string | null;
  blockNumber: string; blockHash: string; transactionHash: string; transactionIndex: number; logIndex: number;
}
export interface StaleOpts { staleLagBlocks: number; heartbeatStaleMs: number }

interface CpRow { block_number: string; block_hash: string; chain_head: string; status: string; stale_reason: string | null; synthetic: boolean; age_ms: number }

export function evaluateStale(cp: CpRow, o: StaleOpts): { stale: boolean; reason: string | null } {
  if (cp.synthetic) return { stale: false, reason: null }; // labelled synthetic fixture: no live indexer
  if (cp.status === "stale") return { stale: true, reason: cp.stale_reason ?? "STALE" };
  const lag = BigInt(cp.chain_head) - BigInt(cp.block_number);
  if (lag > BigInt(o.staleLagBlocks)) return { stale: true, reason: `LAG_${lag}_BLOCKS` };
  if (cp.age_ms > o.heartbeatStaleMs) return { stale: true, reason: "INDEXER_HEARTBEAT_LOST" };
  return { stale: false, reason: null };
}

const CP_SQL = `SELECT block_number, block_hash, chain_head, status, stale_reason, synthetic,
  (extract(epoch FROM (now() - head_seen_at)) * 1000)::float8 AS age_ms FROM checkpoint WHERE chain_id=$1 AND contract=$2`;

/** Balance + nonce come from ONE statement pair inside a REPEATABLE READ snapshot: never a mix of two states. */
export async function getAccount(pool: pg.Pool, chainId: number, contract: string, address: string, o: StaleOpts): Promise<AccountView | null> {
  return withTx(pool, async (c) => {
    const cp = (await c.query(CP_SQL, [chainId, contract])).rows[0] as CpRow | undefined;
    if (!cp) return null;
    const a = (await c.query(`SELECT balance, nonce FROM accounts WHERE chain_id=$1 AND contract=$2 AND owner=$3`, [chainId, contract, address])).rows[0];
    const s = evaluateStale(cp, o);
    return { address, balanceWei: a?.balance ?? "0", nonce: a?.nonce ?? "0", indexedBlock: cp.block_number, indexedHash: cp.block_hash,
      chainHead: cp.chain_head, stale: s.stale, staleReason: s.reason, synthetic: cp.synthetic };
  }, "REPEATABLE READ", true);
}

export type HistoryResult =
  | { ok: true; items: HistoryItem[]; hasMore: boolean; snapshot: { number: string; hash: string }; stale: boolean; staleReason: string | null; synthetic: boolean }
  | { ok: false; reason: "CURSOR_REORG" | "NOT_READY" };

export async function getHistory(
  pool: pg.Pool, chainId: number, contract: string, owner: string, limit: number,
  cursor: { snapshot: { number: string; hash: string }; boundary: [string, number, number] } | null, o: StaleOpts,
): Promise<HistoryResult> {
  // One REPEATABLE READ read-only transaction = one consistent snapshot for checkpoint, canonicality check and rows.
  return withTx(pool, async (c): Promise<HistoryResult> => {
    const cp = (await c.query(CP_SQL, [chainId, contract])).rows[0] as CpRow | undefined;
    if (!cp) return { ok: false, reason: "NOT_READY" };
    let snap = { number: cp.block_number, hash: cp.block_hash };
    if (cursor) {
      // The snapshot block must still be canonical: stored header at that height has that exact hash.
      const b = await c.query(`SELECT hash FROM blocks WHERE chain_id=$1 AND contract=$2 AND number=$3`, [chainId, contract, cursor.snapshot.number]);
      if (b.rows[0]?.hash !== cursor.snapshot.hash || BigInt(cursor.snapshot.number) > BigInt(cp.block_number)) return { ok: false, reason: "CURSOR_REORG" };
      snap = cursor.snapshot;
    }
    const params: unknown[] = [chainId, contract, owner, snap.number];
    let where = "";
    if (cursor) { params.push(cursor.boundary[0], cursor.boundary[1], cursor.boundary[2]); where = "AND (block_number, transaction_index, log_index) < ($5::bigint, $6::int, $7::int)"; }
    params.push(limit + 1);
    const rows = (await c.query(
      `SELECT block_hash, transaction_hash, log_index, block_number, transaction_index, kind, owner, recipient, amount, nonce
         FROM events WHERE chain_id=$1 AND contract=$2 AND owner=$3 AND block_number <= $4::bigint ${where}
         ORDER BY block_number DESC, transaction_index DESC, log_index DESC LIMIT $${params.length}`, params)).rows;
    const s = evaluateStale(cp, o);
    const items: HistoryItem[] = rows.slice(0, limit).map((r) => ({
      id: `${r.block_hash}:${r.transaction_hash}:${r.log_index}`, kind: r.kind, owner: r.owner, recipient: r.recipient, amountWei: r.amount,
      nonce: r.nonce, blockNumber: r.block_number, blockHash: r.block_hash, transactionHash: r.transaction_hash,
      transactionIndex: r.transaction_index, logIndex: r.log_index,
    }));
    return { ok: true, items, hasMore: rows.length > limit, snapshot: snap, stale: s.stale, staleReason: s.reason, synthetic: cp.synthetic };
  }, "REPEATABLE READ", true);
}

export async function healthSnapshot(pool: pg.Pool, chainId: number, contract: string, o: StaleOpts) {
  const cp = (await pool.query(CP_SQL, [chainId, contract])).rows[0] as CpRow | undefined;
  const retry = await pool.query(`SELECT count(*) FILTER (WHERE state='pending')::int AS pending, count(*) FILTER (WHERE state='dead')::int AS dead FROM retry_jobs WHERE chain_id=$1 AND contract=$2`, [chainId, contract]);
  if (!cp) return { initialised: false as const, retry: retry.rows[0] };
  const s = evaluateStale(cp, o);
  return { initialised: true as const, indexedBlock: cp.block_number, indexedHash: cp.block_hash, chainHead: cp.chain_head,
    lagBlocks: (BigInt(cp.chain_head) - BigInt(cp.block_number)).toString(), stale: s.stale, staleReason: s.reason, synthetic: cp.synthetic,
    heartbeatAgeMs: Math.round(cp.age_ms), retry: retry.rows[0] };
}
