import type pg from "pg";
import { IndexedPriorityQueue } from "../scheduler/IndexedPriorityQueue.js";
import type { Logger } from "../logger.js";

export interface RetryJob { id: string; from: bigint; to: bigint; attempts: number; dueMs: number; state: "pending" | "dead"; lastError: string | null }

export interface Backoff { baseMs: number; maxMs: number; maxAttempts: number; jitter: () => number /* [0,1) */ }

/**
 * Durable retry scheduling for failed scan ranges.
 *   source of truth : table retry_jobs (written BEFORE the job is enqueued/acknowledged)
 *   in-memory index : IndexedPriorityQueue (rebuilt from the table on start)
 * Rescheduling the same range id is an O(log n) upsert, success is an O(log n) cancel.
 */
export class RetryScheduler {
  readonly queue = new IndexedPriorityQueue();
  constructor(
    private readonly pool: pg.Pool, private readonly chainId: number, private readonly contract: string,
    private readonly backoff: Backoff, private readonly log: Logger, private readonly now: () => number = Date.now,
  ) {}

  static jobId(from: bigint, to: bigint): string { return `scan:${from}-${to}`; }

  async restore(): Promise<number> {
    const r = await this.pool.query(`SELECT * FROM retry_jobs WHERE chain_id=$1 AND contract=$2 AND state='pending'`, [this.chainId, this.contract]);
    for (const row of r.rows) this.queue.upsert({ id: row.id, dueMs: Number(row.due_ms), priority: row.priority });
    this.log.info("retry_queue_restored", { jobs: r.rowCount });
    return r.rowCount ?? 0;
  }

  /** Record a failure. Returns the job (state 'dead' once attempts are exhausted). */
  async fail(from: bigint, to: bigint, err: Error): Promise<RetryJob> {
    const id = RetryScheduler.jobId(from, to);
    const prev = await this.pool.query(`SELECT attempts FROM retry_jobs WHERE id=$1`, [id]);
    const attempts = (prev.rows[0]?.attempts ?? 0) + 1;
    const dead = attempts >= this.backoff.maxAttempts;
    const delay = Math.min(this.backoff.maxMs, this.backoff.baseMs * 2 ** (attempts - 1));
    const dueMs = this.now() + Math.floor(delay * (0.5 + this.backoff.jitter() / 2)); // "equal jitter"
    // 1) persist first
    await this.pool.query(
      `INSERT INTO retry_jobs(id,chain_id,contract,from_block,to_block,attempts,due_ms,priority,state,last_error)
       VALUES ($1,$2,$3,$4,$5,$6,$7,0,$8,$9)
       ON CONFLICT (id) DO UPDATE SET attempts=$6, due_ms=$7, state=$8, last_error=$9, updated_at=now()`,
      [id, this.chainId, this.contract, from, to, attempts, dueMs, dead ? "dead" : "pending", err.message.slice(0, 500)],
    );
    // 2) then index in memory
    if (dead) this.queue.cancel(id); else this.queue.upsert({ id, dueMs, priority: 0 });
    this.log.warn(dead ? "retry_exhausted" : "retry_scheduled", { id, attempts, dueInMs: dueMs - this.now(), error: err.message });
    return { id, from, to, attempts, dueMs, state: dead ? "dead" : "pending", lastError: err.message };
  }

  async succeed(id: string): Promise<void> {
    await this.pool.query(`DELETE FROM retry_jobs WHERE id=$1`, [id]);
    this.queue.cancel(id);
  }

  /** Everything at or behind the checkpoint is obsolete: delete rows and drop from the in-memory index. */
  async clearUpTo(checkpoint: bigint): Promise<void> {
    const r = await this.pool.query(`DELETE FROM retry_jobs WHERE chain_id=$1 AND contract=$2 AND from_block <= $3 RETURNING id`, [this.chainId, this.contract, checkpoint]);
    for (const row of r.rows) this.queue.cancel(row.id);
  }

  async takeDue(limit = 5): Promise<RetryJob[]> {
    const due = this.queue.popDue(this.now(), limit);
    if (!Array.isArray(due) || due.length === 0) return [];
    const r = await this.pool.query(`SELECT * FROM retry_jobs WHERE id = ANY($1) AND state='pending'`, [due.map((d) => d.id)]);
    return r.rows.map((row) => ({ id: row.id, from: BigInt(row.from_block), to: BigInt(row.to_block), attempts: row.attempts,
      dueMs: Number(row.due_ms), state: "pending" as const, lastError: row.last_error }));
  }

  /** Re-enqueue a job that was popped for execution but not yet resolved (crash-safe: row still exists). */
  pendingCount(): number { return this.queue.size(); }
  nextDueMs(): number | null { return this.queue.peek()?.dueMs ?? null; }
}
