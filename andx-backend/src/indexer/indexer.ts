import type pg from "pg";
import type { Config } from "../config.js";
import type { Logger } from "../logger.js";
import { InconsistentRpcResponse, RpcError, type BlockHeader, type ChainRpc } from "../chain/rpc.js";
import { RetryScheduler } from "./retry.js";
import { CheckpointConflict, InvariantViolation, Store } from "./store.js";

export type TickResult =
  | { kind: "idle"; head: bigint }
  | { kind: "advanced"; to: bigint; blocks: number; events: number }
  | { kind: "rolled_back"; to: bigint; undoneEvents: number }
  | { kind: "retry_scheduled"; jobId: string; attempts: number }
  | { kind: "waiting_retry"; inMs: number }
  | { kind: "stale"; reason: string };

export interface IndexerDeps {
  cfg: Pick<Config, "maxBlocksPerRequest" | "maxReorgDepth" | "retryBaseMs" | "retryMaxMs" | "retryMaxAttempts" | "staleLagBlocks" | "chainId">;
  pool: pg.Pool; rpc: ChainRpc; store: Store; log: Logger; contract: string;
  now?: () => number; jitter?: () => number; sleep?: (ms: number) => Promise<void>;
}

/** Terminal states that require an operator (never auto-recovered). */
export class HaltError extends Error { constructor(readonly reason: string, m: string) { super(m); this.name = "HaltError"; } }

const HEADER_CONCURRENCY = 16n;

export class Indexer {
  readonly retry: RetryScheduler;
  private readonly now: () => number;
  private halted: string | null = null;
  private currentJob: { from: bigint; to: bigint } | null = null;

  constructor(private readonly d: IndexerDeps) {
    this.now = d.now ?? Date.now;
    this.retry = new RetryScheduler(d.pool, d.cfg.chainId, d.contract,
      { baseMs: d.cfg.retryBaseMs, maxMs: d.cfg.retryMaxMs, maxAttempts: d.cfg.retryMaxAttempts, jitter: d.jitter ?? Math.random }, d.log, this.now);
  }

  /** Create checkpoint at the deployment block on first run; restore retry queue. */
  async start(deploymentBlock: bigint): Promise<void> {
    const { rpc, store, log } = this.d;
    if ((await rpc.getChainId()) !== this.d.cfg.chainId) throw new HaltError("WRONG_CHAIN", "RPC chainId does not match CHAIN_ID");
    const existing = await store.getCheckpoint();
    if (existing?.synthetic) throw new HaltError("SYNTHETIC_DB", "refusing to run the live indexer against the synthetic perf fixture");
    if (!existing) {
      const h = await rpc.getHeader(deploymentBlock);
      if (!h) throw new RpcError(`deployment block ${deploymentBlock} not found`);
      await store.initCheckpoint(h, await rpc.getHead());
      log.info("checkpoint_initialised", { block: deploymentBlock, hash: h.hash });
    }
    await this.retry.restore();
  }

  /**
   * One unit of work. Each call is safe to repeat and to kill at any point:
   * nothing is committed until a whole range has been fetched AND cross-validated.
   */
  async tick(): Promise<TickResult> {
    if (this.halted) return { kind: "stale", reason: this.halted };
    const { store, rpc, log } = this.d;
    let from = 0n, to = 0n;
    try {
      const cp = (await store.getCheckpoint())!;
      // If a retry is pending and not yet due, do not hammer the RPC (backoff is the point).
      const due = await this.retry.takeDue(1);
      this.currentJob = due[0] ? { from: due[0].from, to: due[0].to } : null; // attempts accumulate on the same job id
      if (due.length === 0 && this.retry.pendingCount() > 0) {
        return { kind: "waiting_retry", inMs: Math.max(0, (this.retry.nextDueMs() ?? this.now()) - this.now()) };
      }
      const head = await rpc.getHead();
      const lag = head - cp.blockNumber;
      if (lag > 0n) log.info("checkpoint_lag", { checkpoint: cp.blockNumber, head, lag });

      // 1) tip verification / reorg detection
      const tipH = cp.blockNumber <= head ? await rpc.getHeader(cp.blockNumber) : null;
      if (!tipH || tipH.hash !== cp.blockHash) {
        const r = await this.handleReorg(cp.blockNumber, cp.blockHash, head);
        if (r.kind !== "stale") await this.markHealthy(head, lag);
        return r;
      }

      // 2) forward scan of one bounded range
      if (head === cp.blockNumber) { await this.retry.clearUpTo(cp.blockNumber + 1n); await this.markHealthy(head, 0n); return { kind: "idle", head }; }
      from = cp.blockNumber + 1n;
      to = head < from + BigInt(this.d.cfg.maxBlocksPerRequest) - 1n ? head : from + BigInt(this.d.cfg.maxBlocksPerRequest) - 1n;
      const range = await this.fetchValidated(from, to, { number: cp.blockNumber, hash: cp.blockHash });
      await store.commitRange({ number: cp.blockNumber, hash: cp.blockHash }, range, head);
      await this.retry.clearUpTo(to);
      await store.pruneHeaders(1000n);
      log.info("range_committed", { from, to, events: range.logs.length });
      return { kind: "advanced", to, blocks: range.headers.length, events: range.logs.length };
    } catch (e) {
      return this.onError(e as Error, from, to);
    }
  }

  private async markHealthy(head: bigint, lag: bigint): Promise<void> {
    const stale = lag > BigInt(this.d.cfg.staleLagBlocks) ? { reason: `LAG_${lag}_BLOCKS` } : null;
    await this.d.store.setHealth(head, stale);
  }

  private async fetchValidated(from: bigint, to: bigint, parent: { number: bigint; hash: string }) {
    const { rpc, contract } = this.d;
    // Fetch headers in parallel chunks (public RPCs are ~250 ms per call), then validate them strictly in order.
    const fetched: (BlockHeader | null)[] = [];
    for (let start = from; start <= to; start += HEADER_CONCURRENCY) {
      const end = start + HEADER_CONCURRENCY - 1n < to ? start + HEADER_CONCURRENCY - 1n : to;
      const nums: bigint[] = [];
      for (let n = start; n <= end; n++) nums.push(n);
      fetched.push(...(await Promise.all(nums.map((n) => rpc.getHeader(n)))));
    }
    const headers: BlockHeader[] = [];
    for (let n = from; n <= to; n++) {
      const h = fetched[Number(n - from)] ?? null;
      if (!h) throw new InconsistentRpcResponse(`header ${n} missing (head moved backwards?)`);
      if (h.number !== n) throw new InconsistentRpcResponse(`header number ${h.number} != requested ${n}`);
      const prev = headers.length ? headers[headers.length - 1]! : parent;
      if (h.parentHash !== prev.hash) throw new InconsistentRpcResponse(`parent mismatch at ${n}: ${h.parentHash} != ${prev.hash}`);
      headers.push(h);
    }
    const logs = await rpc.getVaultLogs(from, to, contract);
    const byNum = new Map(headers.map((h) => [h.number, h.hash]));
    for (const l of logs) {
      const want = byNum.get(l.blockNumber);
      if (want === undefined) throw new InconsistentRpcResponse(`log outside requested range: block ${l.blockNumber}`);
      if (l.blockHash !== want) throw new InconsistentRpcResponse(`log blockHash ${l.blockHash} != canonical ${want} at ${l.blockNumber}`);
    }
    // Tip must not have moved while we were reading: re-read last header after logs.
    const last = headers[headers.length - 1]!;
    const again = await rpc.getHeader(to);
    if (!again || again.hash !== last.hash) throw new InconsistentRpcResponse(`tip ${to} changed during scan`);
    return { headers, logs };
  }

  private async handleReorg(cpNum: bigint, cpHash: string, head: bigint): Promise<TickResult> {
    const { rpc, store, log, cfg } = this.d;
    const cp = (await store.getCheckpoint())!;
    log.warn("reorg_detected", { checkpoint: cpNum, head });
    for (let depth = 1; depth <= cfg.maxReorgDepth; depth++) {
      const cand = cpNum - BigInt(depth);
      if (cand < cp.deploymentBlock) break;
      const stored = await store.getBlockHash(cand);
      const live = cand <= head ? await rpc.getHeader(cand) : null;
      if (stored && live && live.hash === stored) {
        const undone = await store.rollbackTo({ number: cpNum, hash: cpHash }, live, head);
        log.warn("rollback", { from: cpNum, to: cand, depth, undoneEvents: undone });
        return { kind: "rolled_back", to: cand, undoneEvents: undone };
      }
    }
    // Deeper than the bound (or below deployment): stop claiming healthy data. Automated deep recovery is out of scope.
    const reason = `DEEP_REORG_BEYOND_${cfg.maxReorgDepth}`;
    this.halted = reason;
    await store.setHealth(head, { reason });
    log.error("deep_reorg_halt", { checkpoint: cpNum, head, reason });
    return { kind: "stale", reason };
  }

  private async onError(e: Error, from: bigint, to: bigint): Promise<TickResult> {
    const { store, log } = this.d;
    if (e instanceof InvariantViolation || e instanceof HaltError) {
      const reason = e instanceof HaltError ? e.reason : "ACCOUNTING_INVARIANT";
      this.halted = reason;
      await store.setHealth(null, { reason }).catch(() => {});
      log.error("halt", { reason, error: e.message });
      return { kind: "stale", reason };
    }
    if (e instanceof CheckpointConflict) { log.error("checkpoint_conflict", { error: e.message }); throw e; }
    if (e instanceof RpcError || (e as { code?: string }).code) {
      if (this.currentJob) { from = this.currentJob.from; to = this.currentJob.to; }
      else if (from === 0n) { // failure before a range was chosen (e.g. getHead): retry the tip probe
        const cp = (await store.getCheckpoint())!;
        from = cp.blockNumber + 1n; to = from;
      }
      const job = await this.retry.fail(from, to, e);
      await store.setHealth(null, { reason: job.state === "dead" ? "RPC_RETRIES_EXHAUSTED" : "RPC_UNAVAILABLE" }).catch(() => {});
      return { kind: "retry_scheduled", jobId: job.id, attempts: job.attempts };
    }
    throw e;
  }

  /** Long-running loop with a sleep between ticks; stops when `signal` aborts. */
  async run(signal: AbortSignal, pollMs: number): Promise<void> {
    const sleep = this.d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    while (!signal.aborted) {
      const r = await this.tick();
      // keep draining while there is work; otherwise poll slowly
      if (r.kind === "advanced" || r.kind === "rolled_back") continue;
      await sleep(r.kind === "waiting_retry" ? Math.min(pollMs, Math.max(50, r.inMs)) : pollMs);
    }
  }
}
