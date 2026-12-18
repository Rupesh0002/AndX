import { describe, it, expect, afterEach } from "vitest";
import { FakeChain, addr, drain, harness, projection, rpcErr, sym, type Harness } from "../helpers.js";
import { WriterLock } from "../../src/indexer/lock.js";
import { Indexer } from "../../src/indexer/indexer.js";
import { silentLogger } from "../../src/logger.js";
import { Store } from "../../src/indexer/store.js";

const C = addr(0xc0ffee), A = addr(0xa11ce), B = addr(0xb0b);
let h: Harness | undefined;
afterEach(async () => { await h?.db.drop(); h = undefined; });

function chain3() {
  const c = new FakeChain();
  c.addBlock(10, sym("g10"), sym("g9"));
  c.addBlock(11, sym("g11"), sym("g10")); c.dep(11, sym("g11"), sym("tx1"), A, 1000n);
  c.addBlock(12, sym("g12"), sym("g11")); c.wd(12, sym("g12"), sym("tx2"), A, B, 300n, 0n);
  return c;
}
const snap = (x: Harness) => projection(x.db, [A, B]);

describe("duplicate / out-of-order delivery", () => {
  it("duplicate log entries and shuffled order credit exactly once", async () => {
    const c = chain3();
    c.logTransform = (l) => [...l, ...l].reverse(); // duplicated AND reversed
    h = await harness(c, C); await h.indexer.start(10n);
    await drain(h.indexer);
    const s = await snap(h);
    expect(s.balances[A]).toBe("700"); expect(s.nonces[A]).toBe("1"); expect(s.liability).toBe("700");
    expect((await h.db.pool.query("SELECT count(*)::int n FROM events")).rows[0].n).toBe(2);
  });
});

describe("RPC failures use the custom scheduler, durably", () => {
  it("timeout/429 -> persisted retry job, backoff, no checkpoint advance, success clears it", async () => {
    const c = chain3(); h = await harness(c, C); await h.indexer.start(10n);
    c.failures = [rpcErr("timeout"), rpcErr("429 Too Many Requests")];
    const r1 = await h.indexer.tick();
    expect(r1).toMatchObject({ kind: "retry_scheduled", attempts: 1 });
    expect(h.indexer.retry.queue.size()).toBe(1);
    const row = (await h.db.pool.query("SELECT * FROM retry_jobs")).rows[0];
    expect(row.attempts).toBe(1); expect(row.state).toBe("pending");
    expect((await snap(h)).cp.block_number).toBe("10");
    // before due: no RPC call is made (backoff honoured)
    const calls = c.calls;
    expect(await h.indexer.tick()).toMatchObject({ kind: "waiting_retry" });
    expect(c.calls).toBe(calls);
    // due -> second failure (429) -> attempts 2, delay doubles
    h.clock.t += 10_000;
    expect(await h.indexer.tick()).toMatchObject({ kind: "retry_scheduled", attempts: 2 });
    const d2 = Number((await h.db.pool.query("SELECT due_ms FROM retry_jobs")).rows[0].due_ms) - h.clock.t;
    expect(d2).toBeGreaterThanOrEqual(500); expect(d2).toBeLessThanOrEqual(1000);
    h.clock.t += 10_000;
    expect((await h.indexer.tick()).kind).toBe("advanced");
    expect((await h.db.pool.query("SELECT count(*)::int n FROM retry_jobs")).rows[0].n).toBe(0);
    expect(h.indexer.retry.queue.size()).toBe(0);
    expect((await snap(h)).balances[A]).toBe("700");
  });

  it("retries are bounded: exhausted -> dead job, stale reason, no silent success", async () => {
    const c = chain3(); h = await harness(c, C, { retryMaxAttempts: 3 }); await h.indexer.start(10n);
    for (let i = 0; i < 3; i++) { c.failures = [rpcErr("down")]; await h.indexer.tick(); h.clock.t += 100_000; }
    const row = (await h.db.pool.query("SELECT state, attempts FROM retry_jobs")).rows[0];
    expect(row).toMatchObject({ state: "dead", attempts: 3 });
    expect((await h.db.pool.query("SELECT status, stale_reason FROM checkpoint")).rows[0]).toMatchObject({ status: "stale", stale_reason: "RPC_RETRIES_EXHAUSTED" });
    expect((await snap(h)).cp.block_number).toBe("10");
  });

  it("restart: pending retry survives process death and is rebuilt into the queue", async () => {
    const c = chain3(); h = await harness(c, C); await h.indexer.start(10n);
    c.failures = [rpcErr("down")]; await h.indexer.tick();
    const due = h.indexer.retry.queue.peek()!.dueMs;
    // "process dies": brand-new Indexer + empty in-memory queue
    const ix2 = h.makeIndexer(c); await ix2.start(10n);
    expect(ix2.retry.queue.size()).toBe(1);
    expect(ix2.retry.queue.peek()!.dueMs).toBe(due);
    expect(await ix2.tick()).toMatchObject({ kind: "waiting_retry" });
    h.clock.t = due + 1;
    expect((await ix2.tick()).kind).toBe("advanced");
    expect((await snap(h)).balances[A]).toBe("700");
  });
});

describe("inconsistent RPC responses are rejected, nothing committed", () => {
  it("log blockHash != canonical header", async () => {
    const c = chain3(); h = await harness(c, C); await h.indexer.start(10n);
    c.logTransform = (l) => l.map((x, i) => (i === 0 ? { ...x, blockHash: sym("other") } : x));
    expect((await h.indexer.tick()).kind).toBe("retry_scheduled");
    expect((await snap(h)).cp.block_number).toBe("10");
    expect((await h.db.pool.query("SELECT count(*)::int n FROM events")).rows[0].n).toBe(0);
  });
  it("broken parent linkage", async () => {
    const c = chain3(); c.addBlock(12, sym("g12"), sym("WRONG")); h = await harness(c, C); await h.indexer.start(10n);
    expect((await h.indexer.tick()).kind).toBe("retry_scheduled");
    expect((await snap(h)).cp.block_number).toBe("10");
  });
  it("tip changes while logs are fetched", async () => {
    const c = chain3(); h = await harness(c, C); await h.indexer.start(10n);
    c.onGetLogs = () => { c.addBlock(12, sym("g12-new"), sym("g11")); };
    expect((await h.indexer.tick()).kind).toBe("retry_scheduled");
    expect((await h.db.pool.query("SELECT count(*)::int n FROM blocks")).rows[0].n).toBe(1); // only the anchor
  });
  it("log outside requested range", async () => {
    const c = chain3(); h = await harness(c, C); await h.indexer.start(10n);
    c.logTransform = (l) => [...l, { ...l[0]!, blockNumber: 99n }];
    expect((await h.indexer.tick()).kind).toBe("retry_scheduled");
  });
});

describe("atomicity & crash boundaries", () => {
  it("a failure midway through a range leaves NO partial data and no checkpoint move", async () => {
    const c = chain3(); // withdrawal of 5000 > deposit: projection throws after the deposit row was inserted in the same tx
    c.wd(12, sym("g12"), sym("txBad"), A, B, 5000n, 1n, 1);
    h = await harness(c, C); await h.indexer.start(10n);
    expect(await h.indexer.tick()).toMatchObject({ kind: "stale", reason: "ACCOUNTING_INVARIANT" });
    expect((await h.db.pool.query("SELECT count(*)::int n FROM events")).rows[0].n).toBe(0);
    expect((await h.db.pool.query("SELECT count(*)::int n FROM accounts")).rows[0].n).toBe(0);
    expect((await snap(h)).cp.block_number).toBe("10");
    expect((await h.db.pool.query("SELECT status FROM checkpoint")).rows[0].status).toBe("stale");
  });

  it("kill at the commit boundary (after commit, before retry cleanup) -> restart: no dup credit, checkpoint==data", async () => {
    const c = chain3(); h = await harness(c, C); await h.indexer.start(10n);
    c.failures = [rpcErr("blip")]; await h.indexer.tick();              // job pending
    h.clock.t += 100_000;
    // Simulate the process being killed right after commitRange returned: run commit manually, skip clearUpTo
    const cp = (await h.store.getCheckpoint())!;
    const headers = [11n, 12n].map((n) => ({ number: n, hash: n === 11n ? sym("g11") : sym("g12"), parentHash: n === 11n ? sym("g10") : sym("g11") }));
    await h.store.commitRange({ number: cp.blockNumber, hash: cp.blockHash }, { headers, logs: c.logs }, 12n);
    const ix2 = h.makeIndexer(c); await ix2.start(10n);                 // restart
    await drain(ix2);
    const s = await snap(h);
    expect(s.balances[A]).toBe("700"); expect(s.nonces[A]).toBe("1"); expect(s.liability).toBe("700");
    expect(s.cp.block_number).toBe("12");
    const sum = (await h.db.pool.query("SELECT sum(balance) s FROM accounts")).rows[0].s;
    expect(sum).toBe(s.liability);
    expect((await h.db.pool.query("SELECT count(*)::int n FROM retry_jobs")).rows[0].n).toBe(0);
  });

  it("stale writer is fenced: commit with an outdated expected checkpoint is rejected", async () => {
    const c = chain3(); h = await harness(c, C); await h.indexer.start(10n);
    await drain(h.indexer);
    const headers = [{ number: 11n, hash: sym("g11"), parentHash: sym("g10") }];
    await expect(h.store.commitRange({ number: 10n, hash: sym("g10") }, { headers, logs: c.logs.slice(0, 1) }, 12n)).rejects.toThrow(/expected 10/);
    expect((await snap(h)).balances[A]).toBe("700");
  });

  it("second indexer cannot own the checkpoint (advisory lock)", async () => {
    const c = chain3(); h = await harness(c, C);
    const l1 = new WriterLock(h.db.url, "andx:indexer:31337:" + C), l2 = new WriterLock(h.db.url, "andx:indexer:31337:" + C);
    expect(await l1.acquire(() => {})).toBe(true);
    expect(await l2.acquire(() => {})).toBe(false);
    await l1.release();
    expect(await l2.acquire(() => {})).toBe(true);
    await l2.release();
  });

  it("refuses to run the live indexer against a synthetic fixture", async () => {
    const c = chain3(); h = await harness(c, C);
    await h.db.pool.query(`INSERT INTO checkpoint(chain_id,contract,deployment_block,block_number,block_hash,chain_head,synthetic) VALUES (31337,$1,0,5,$2,5,true)`, [C, sym("x")]);
    await expect(h.indexer.start(10n)).rejects.toThrow(/synthetic/);
  });
});

describe("reorgs against the scripted chain", () => {
  async function build(depth: number) {
    const c = new FakeChain(); c.addBlock(10, sym("r10"), sym("r9"));
    h = await harness(c, C); await h.indexer.start(10n);
    for (let n = 11; n < 11 + depth + 2; n++) {
      c.addBlock(n, sym("r" + n), sym("r" + (n - 1))); c.dep(n, sym("r" + n), sym("rt" + n), A, 100n);
    }
    await drain(h.indexer);
    return c;
  }
  for (const depth of [1, 2, 3]) {
    it(`depth ${depth}: orphan deposits undone, replacement applied`, async () => {
      const c = await build(depth);
      const tip = 10 + depth + 2;
      expect((await snap(h!)).balances[A]).toBe(String(100 * (depth + 2)));
      const anc = tip - depth;
      c.truncateAbove(anc);
      for (let n = anc + 1; n <= tip; n++) { c.addBlock(n, sym("new" + n), n === anc + 1 ? sym("r" + anc) : sym("new" + (n - 1))); c.dep(n, sym("new" + n), sym("nt" + n), B, 7n); }
      const r = await h!.indexer.tick();
      expect(r).toMatchObject({ kind: "rolled_back", to: BigInt(anc) });
      await drain(h!.indexer);
      const s = await snap(h!);
      expect(s.balances[A]).toBe(String(100 * (anc - 10)));
      expect(s.balances[B]).toBe(String(7 * depth));
      expect(s.liability).toBe(String(100 * (anc - 10) + 7 * depth));
    });
  }
  it("reorg deeper than the bound halts as stale and stops claiming healthy data", async () => {
    const c = await build(4);                      // tip = 16
    c.truncateAbove(11);                           // replace blocks 12..16 (5 deep)
    for (let n = 12; n <= 16; n++) c.addBlock(n, sym("d" + n), n === 12 ? sym("r11") : sym("d" + (n - 1)));
    const r = await h!.indexer.tick();
    expect(r).toMatchObject({ kind: "stale", reason: "DEEP_REORG_BEYOND_3" });
    expect((await h!.db.pool.query("SELECT status, stale_reason FROM checkpoint")).rows[0]).toMatchObject({ status: "stale", stale_reason: "DEEP_REORG_BEYOND_3" });
    expect(await h!.indexer.tick()).toMatchObject({ kind: "stale" }); // stays halted
  });
  it("replacement branch reusing a transaction hash: canonical once", async () => {
    const c = new FakeChain(); c.addBlock(10, sym("q10"), sym("q9"));
    h = await harness(c, C); await h.indexer.start(10n);
    c.addBlock(11, sym("qa"), sym("q10")); c.dep(11, sym("qa"), sym("same-tx"), A, 50n);
    await drain(h.indexer);
    c.truncateAbove(10); c.addBlock(11, sym("qb"), sym("q10")); c.dep(11, sym("qb"), sym("same-tx"), A, 50n);
    await h.indexer.tick(); await drain(h.indexer);
    const rows = (await h.db.pool.query("SELECT block_hash FROM events WHERE transaction_hash=$1", [sym("same-tx")])).rows;
    expect(rows).toEqual([{ block_hash: sym("qb") }]);
    expect((await snap(h)).balances[A]).toBe("50");
  });
  it("bounded range scanning (2 blocks per request) catches up from far behind", async () => {
    const c = new FakeChain(); c.addBlock(10, sym("l10"), sym("l9")); h = await harness(c, C, { maxBlocksPerRequest: 2 });
    await h.indexer.start(10n);
    for (let n = 11; n <= 20; n++) c.addBlock(n, sym("l" + n), sym("l" + (n - 1)));
    expect(await h.indexer.tick()).toMatchObject({ kind: "advanced", blocks: 2 });
    await drain(h.indexer, 20);
    expect((await h.db.pool.query("SELECT block_number FROM checkpoint")).rows[0].block_number).toBe("20");
  });
});
