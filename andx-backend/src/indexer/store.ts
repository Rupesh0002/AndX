import type pg from "pg";
import { withTx } from "../db/pool.js";
import type { BlockHeader, VaultLog } from "../chain/rpc.js";

export interface Checkpoint {
  chainId: number; contract: string; deploymentBlock: bigint; blockNumber: bigint; blockHash: string;
  totalLiability: string; chainHead: bigint; status: "ok" | "stale"; staleReason: string | null; synthetic: boolean;
}
export class InvariantViolation extends Error { constructor(m: string) { super(m); this.name = "InvariantViolation"; } }
export class CheckpointConflict extends Error { constructor(m: string) { super(m); this.name = "CheckpointConflict"; } }

export interface RangeCommit { headers: BlockHeader[]; logs: VaultLog[] }

/**
 * All durable state changes go through here. Every method that touches projection+checkpoint
 * runs in ONE transaction, takes `SELECT ... FOR UPDATE` on the checkpoint row (single-writer fence)
 * and compares the stored checkpoint to what the caller scanned from (compare-and-set).
 */
export class Store {
  constructor(private readonly pool: pg.Pool, readonly chainId: number, readonly contract: string) {}

  private static row(r: Record<string, unknown>): Checkpoint {
    return {
      chainId: Number(r.chain_id), contract: r.contract as string, deploymentBlock: BigInt(r.deployment_block as string),
      blockNumber: BigInt(r.block_number as string), blockHash: r.block_hash as string, totalLiability: r.total_liability as string,
      chainHead: BigInt(r.chain_head as string), status: r.status as "ok" | "stale", staleReason: (r.stale_reason as string) ?? null,
      synthetic: r.synthetic as boolean,
    };
  }

  async getCheckpoint(): Promise<Checkpoint | null> {
    const r = await this.pool.query("SELECT * FROM checkpoint WHERE chain_id=$1 AND contract=$2", [this.chainId, this.contract]);
    return r.rows[0] ? Store.row(r.rows[0]) : null;
  }

  /** First start: anchor at the deployment block header. No events exist before it. */
  async initCheckpoint(h: BlockHeader, head: bigint): Promise<void> {
    await withTx(this.pool, async (c) => {
      await c.query(
        `INSERT INTO blocks(chain_id,contract,number,hash,parent_hash) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
        [this.chainId, this.contract, h.number, h.hash, h.parentHash],
      );
      await c.query(
        `INSERT INTO checkpoint(chain_id,contract,deployment_block,block_number,block_hash,chain_head) VALUES ($1,$2,$3,$3,$4,$5) ON CONFLICT DO NOTHING`,
        [this.chainId, this.contract, h.number, h.hash, head],
      );
    });
  }

  /** Heartbeat + stale flag. Deliberately outside the data transaction: it carries no money state. */
  async setHealth(head: bigint | null, stale: { reason: string } | null): Promise<void> {
    await this.pool.query(
      `UPDATE checkpoint SET chain_head = COALESCE($3, chain_head), head_seen_at = CASE WHEN $3::bigint IS NULL THEN head_seen_at ELSE now() END,
         status = $4, stale_reason = $5, updated_at = now() WHERE chain_id=$1 AND contract=$2 AND NOT synthetic`,
      [this.chainId, this.contract, head, stale ? "stale" : "ok", stale?.reason ?? null],
    );
  }

  async getBlockHash(n: bigint): Promise<string | null> {
    const r = await this.pool.query("SELECT hash FROM blocks WHERE chain_id=$1 AND contract=$2 AND number=$3", [this.chainId, this.contract, n]);
    return r.rows[0]?.hash ?? null;
  }

  private async lock(c: pg.PoolClient): Promise<Checkpoint> {
    const r = await c.query("SELECT * FROM checkpoint WHERE chain_id=$1 AND contract=$2 FOR UPDATE", [this.chainId, this.contract]);
    if (!r.rows[0]) throw new CheckpointConflict("checkpoint missing");
    const cp = Store.row(r.rows[0]);
    if (cp.synthetic) throw new CheckpointConflict("refusing to write: synthetic performance fixture");
    return cp;
  }

  /**
   * Atomically: insert headers+events (idempotent), apply projection for events that were
   * ACTUALLY inserted, advance the checkpoint. Replay of the same range inserts nothing -> no effect.
   */
  async commitRange(expected: { number: bigint; hash: string }, range: RangeCommit, head: bigint): Promise<void> {
    await withTx(this.pool, async (c) => {
      const cp = await this.lock(c);
      if (cp.blockNumber !== expected.number || cp.blockHash !== expected.hash) {
        throw new CheckpointConflict(`expected ${expected.number}/${expected.hash} found ${cp.blockNumber}/${cp.blockHash}`);
      }
      let liability = BigInt(cp.totalLiability);
      const byBlock = new Map<string, VaultLog[]>();
      for (const l of range.logs) (byBlock.get(l.blockHash) ?? byBlock.set(l.blockHash, []).get(l.blockHash)!).push(l);

      for (const h of range.headers) {
        await c.query(
          `INSERT INTO blocks(chain_id,contract,number,hash,parent_hash) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
          [this.chainId, this.contract, h.number, h.hash, h.parentHash],
        );
        const logs = (byBlock.get(h.hash) ?? []).sort((a, b) => a.transactionIndex - b.transactionIndex || a.logIndex - b.logIndex);
        for (const l of logs) {
          const ins = await c.query(
            `INSERT INTO events(chain_id,contract,block_hash,transaction_hash,log_index,block_number,transaction_index,kind,owner,recipient,amount,nonce)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING RETURNING 1`,
            [this.chainId, this.contract, l.blockHash, l.transactionHash, l.logIndex, l.blockNumber, l.transactionIndex, l.kind, l.owner,
             l.recipient, l.amount.toString(), l.nonce?.toString() ?? null],
          );
          if (ins.rowCount === 0) continue; // duplicate delivery: no projection effect
          liability = await this.apply(c, l, liability);
        }
      }
      const tip = range.headers[range.headers.length - 1]!;
      await c.query(
        `UPDATE checkpoint SET block_number=$3, block_hash=$4, total_liability=$5, chain_head=$6, head_seen_at=now(),
           status='ok', stale_reason=NULL, updated_at=now() WHERE chain_id=$1 AND contract=$2`,
        [this.chainId, this.contract, tip.number, tip.hash, liability.toString(), head],
      );
    });
  }

  private async apply(c: pg.PoolClient, l: VaultLog, liability: bigint): Promise<bigint> {
    await c.query(`INSERT INTO accounts(chain_id,contract,owner) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [this.chainId, this.contract, l.owner]);
    const a = (await c.query(`SELECT balance, nonce FROM accounts WHERE chain_id=$1 AND contract=$2 AND owner=$3 FOR UPDATE`, [this.chainId, this.contract, l.owner])).rows[0];
    const bal = BigInt(a.balance), nonce = BigInt(a.nonce);
    if (l.kind === "deposit") {
      await c.query(`UPDATE accounts SET balance=$4 WHERE chain_id=$1 AND contract=$2 AND owner=$3`, [this.chainId, this.contract, l.owner, (bal + l.amount).toString()]);
      return liability + l.amount;
    }
    if (l.amount > bal) throw new InvariantViolation(`withdrawal ${l.transactionHash} exceeds projected balance of ${l.owner}`);
    if (l.nonce !== nonce) throw new InvariantViolation(`withdrawal nonce ${l.nonce} != projected nonce ${nonce} for ${l.owner}`);
    await c.query(`UPDATE accounts SET balance=$4, nonce=$5 WHERE chain_id=$1 AND contract=$2 AND owner=$3`,
      [this.chainId, this.contract, l.owner, (bal - l.amount).toString(), (nonce + 1n).toString()]);
    return liability - l.amount;
  }

  /** Undo every block above `ancestor` and move the checkpoint back, atomically. Returns undone event count. */
  async rollbackTo(expected: { number: bigint; hash: string }, ancestor: BlockHeader, head: bigint): Promise<number> {
    return withTx(this.pool, async (c) => {
      const cp = await this.lock(c);
      if (cp.blockNumber !== expected.number || cp.blockHash !== expected.hash) throw new CheckpointConflict("rollback CAS failed");
      const anc = await c.query("SELECT hash FROM blocks WHERE chain_id=$1 AND contract=$2 AND number=$3", [this.chainId, this.contract, ancestor.number]);
      if (anc.rows[0]?.hash !== ancestor.hash) throw new CheckpointConflict("ancestor not stored");
      const evs = await c.query(
        `SELECT kind, owner, amount, nonce FROM events WHERE chain_id=$1 AND contract=$2 AND block_number > $3
         ORDER BY block_number DESC, transaction_index DESC, log_index DESC`, [this.chainId, this.contract, ancestor.number]);
      let liability = BigInt(cp.totalLiability);
      for (const e of evs.rows) {
        const amt = BigInt(e.amount);
        if (e.kind === "deposit") {
          await c.query(`UPDATE accounts SET balance = balance - $4 WHERE chain_id=$1 AND contract=$2 AND owner=$3`, [this.chainId, this.contract, e.owner, amt.toString()]);
          liability -= amt;
        } else {
          await c.query(`UPDATE accounts SET balance = balance + $4, nonce = $5 WHERE chain_id=$1 AND contract=$2 AND owner=$3`,
            [this.chainId, this.contract, e.owner, amt.toString(), e.nonce]); // nonce restored to the value it had BEFORE this withdrawal
          liability += amt;
        }
      }
      await c.query(`DELETE FROM blocks WHERE chain_id=$1 AND contract=$2 AND number > $3`, [this.chainId, this.contract, ancestor.number]); // cascades events
      await c.query(
        `UPDATE checkpoint SET block_number=$3, block_hash=$4, total_liability=$5, chain_head=$6, updated_at=now()
         WHERE chain_id=$1 AND contract=$2`, [this.chainId, this.contract, ancestor.number, ancestor.hash, liability.toString(), head]);
      return evs.rowCount ?? 0;
    });
  }

  /** Drop headers far behind the tip; only the reorg window + cursor snapshots need them. */
  async pruneHeaders(keep: bigint): Promise<void> {
    await this.pool.query(
      `DELETE FROM blocks b USING checkpoint c WHERE b.chain_id=c.chain_id AND b.contract=c.contract AND c.chain_id=$1 AND c.contract=$2
         AND b.number < c.block_number - $3 AND b.number > c.deployment_block AND NOT EXISTS (
           SELECT 1 FROM events e WHERE e.chain_id=b.chain_id AND e.contract=b.contract AND e.block_hash=b.hash)`,
      [this.chainId, this.contract, keep],
    );
  }
}
