/** Benchmark for IndexedPriorityQueue. Run: node --expose-gc --import tsx src/dsa/bench.ts  (make bench-dsa) */
import os from "node:os";
import fs from "node:fs";
import { IndexedPriorityQueue } from "../scheduler/IndexedPriorityQueue.js";

const SEED = Number(process.env.SEED ?? 20261203);
let s = SEED >>> 0;
const rnd = (n: number) => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s % n; };
const gc = (globalThis as { gc?: () => void }).gc;
const heapMB = () => { gc?.(); return Math.round((process.memoryUsage().heapUsed / 1048576) * 10) / 10; };
const t = <T>(f: () => T) => { const a = performance.now(); const r = f(); return { ms: Math.round((performance.now() - a) * 100) / 100, r }; };

const results: Record<string, unknown>[] = [];

for (const n of [10_000, 100_000]) {
  const q = new IndexedPriorityQueue();
  const before = heapMB();
  const ins = t(() => { for (let i = 0; i < n; i++) q.upsert({ id: "j" + i, dueMs: rnd(1e9), priority: rnd(10) }); });
  const after = heapMB();
  const resched = t(() => { for (let i = 0; i < 100_000; i++) q.upsert({ id: "j" + rnd(n), dueMs: rnd(1e9), priority: rnd(10) }); });
  let cancelled = 0;
  const canc = t(() => { for (let i = 0; i < 100_000; i++) if (q.cancel("j" + rnd(n)) === true) cancelled++; });
  const sizeAfterCancel = q.size();
  const refill = t(() => { for (let i = 0; i < n; i++) q.upsert({ id: "j" + i, dueMs: rnd(1e9), priority: rnd(10) }); });
  const pop = t(() => { let k = 0; for (;;) { const r = q.popDue(Number.MAX_SAFE_INTEGER, 1000); if (!Array.isArray(r) || r.length === 0) break; k += r.length; } return k; });
  q.checkInvariants();
  results.push({
    liveEntries: n, seed: SEED,
    insertOps: n, insertMs: ins.ms, insertUsPerOp: +(ins.ms * 1000 / n).toFixed(3),
    rescheduleOps: 100_000, rescheduleMs: resched.ms, rescheduleUsPerOp: +(resched.ms * 1000 / 100_000).toFixed(3),
    cancelOps: 100_000, cancelHits: cancelled, cancelMs: canc.ms, cancelUsPerOp: +(canc.ms * 1000 / 100_000).toFixed(3), sizeAfterCancel,
    refillMs: refill.ms, popDueAllOps: pop.r, popDueAllMs: pop.ms, popDueUsPerEntry: +(pop.ms * 1000 / pop.r).toFixed(3),
    heapMBBefore: before, heapMBAfterInsert: after,
  });
}

// churn: same 10 ids updated repeatedly; structure size and heap must not grow with update count
const churn: Record<string, number>[] = [];
{
  const q = new IndexedPriorityQueue();
  for (let i = 0; i < 10; i++) q.upsert({ id: "c" + i, dueMs: i, priority: 0 });
  let done = 0;
  for (const total of [100_000, 1_000_000, 5_000_000]) {
    while (done < total) { q.upsert({ id: "c" + (done % 10), dueMs: rnd(1e9), priority: rnd(10) }); done++; }
    churn.push({ updates: total, size: q.size(), heapMB: heapMB() });
  }
  q.checkInvariants();
}
const out = {
  note: "MEASURED on this machine; single process, single run per size (timings are indicative, Big-O comes from the invariants in IndexedPriorityQueue.ts, not from these numbers)",
  node: process.version, os: `${os.type()} ${os.release()} ${os.arch()}`, cpu: os.cpus()[0]?.model, cpus: os.cpus().length, memTotalMiB: Math.round(os.totalmem() / 1048576),
  seed: SEED, gcExposed: !!gc, peakRssMiB: Math.round(process.resourceUsage().maxRSS / 1024), // maxRSS is KiB on Linux; includes the node runtime itself (~45 MiB) results, churn,
};
fs.mkdirSync("evidence/dsa", { recursive: true });
fs.writeFileSync("evidence/dsa/bench.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
