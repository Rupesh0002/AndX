# REPORT — AndX Vault (target ≤ 1,800 words, logs excluded)

> **Run provenance.** No Docker daemon existed in the authoring environment: `make up/test/load` and the Dockerfiles/compose are **written but not executed**.
> **Layout and reruns.** The repo was later split into `andx-solidity/`, `andx-backend/`, `andx-frontend/`; paths below use that layout. Contracts, frontend and backend unit tests were re-run on Windows (Node 26, PostgreSQL 16.16, Foundry 1.11.0): `forge test` 28/28, frontend 18/18, backend 44 pass / 7 skipped (the real-chain tests need `anvil`, blocked by a Windows policy there, so they were not re-run). Polygon Amoy (80002) support was added afterwards and has **not** been run live yet.
> Everything below marked MEASURED was run natively (Linux, 4 vCPU Xeon 2.1 GHz, 15 GiB; PostgreSQL 16.15, anvil 1.5.1, k6 0.55.0, Node 22). Evidence is in each project's `evidence/` folder (`andx-solidity`, `andx-backend`, `andx-frontend`).

## 1. Implemented / partial / omitted
| Req. | Status |
|---|---|
| §02 Contract (EIP-712, strict ECDSA, nonces, reentrancy, liability) | **Implemented**, 27 unit + 5 stateful invariants |
| §03 Projection/API (idempotent events, snapshot cursors, reorg ≤3, stale, single writer, retries) | **Implemented** |
| §04 Web flow (connect, review, sign, relayer submit, wrong chain/account change, reverted, stale) | **Implemented**; real browser run passed (demo wallet). Injected-wallet path exercised only with a mocked EIP-1193 provider (no MetaMask here) → **partial** |
| §05 DSA integrated | **Implemented** (`andx-backend/src/scheduler`), used by `RetryScheduler` |
| §06 tests | **Implemented** (matrix §6). No external audit. |
| §07 Load + Docker | k6 runs **MEASURED**; Docker stack **untested here**; 1,000/10,000-VU stages **NOT RUN** → **partial** |
| 3–5 min recording | **Omitted** (a headless Playwright log + screenshots are in `andx-frontend/evidence/e2e/` instead) |

## 2. Architecture, state, invariants
```
 anvil ──JSON-RPC──▶ Indexer ──(1 tx per range)──▶ PostgreSQL ◀── API ◀── Web (viem, wallet)
   ▲  retry_jobs ⇄ IndexedPriorityQueue (rebuilt from table)        ▲ history cursor = HMAC(snapshot block/hash, boundary, account)
   └───────────── signed Withdraw submitted by ANY account ──────────┘
```
Durable: `blocks`, `events`, `accounts`, `checkpoint`, `retry_jobs`. Derived/in-memory: the queue, API caches (none).
Invariants: **I1** `balance(owner)=Σdeposits−Σwithdrawals` per canonical events; **I2** `nonce(owner)` = count of canonical `Withdrawn`; **I3** `checkpoint.total_liability=Σbalances`; **I4** checkpoint block/hash always equals the highest stored canonical header, committed in the *same* transaction as the data; **I5** on-chain `balance(vault) ≥ totalLiability`.
Schema keys: events PK `(chain,contract,blockHash,txHash,logIndex)` (a tx replayed in another block is a *different* event); history index `(chain,contract,owner,block DESC,txIndex DESC,logIndex DESC)` — `EXPLAIN` shows an index scan, no sort, 0.13 ms (`andx-backend/evidence/load/explain-history.txt`).

## 3. Data structure (`IndexedPriorityQueue.ts`)
Array min-heap + `Map<id,index>`; order `(dueMs, priority, id)`. Invariants **H1** heap order, **H2** `pos[heap[i].id]===i` and `pos.size===heap.length`. `upsert`/`cancel` O(log n) (one map lookup + one sift of height ≤ log₂n; upsert sifts up *or* down), `peek`/`size` O(1), `popDue` O(1) if nothing is due else O(k log n). Removal is eager: no tombstones, memory O(n). Returned entries are frozen copies.
Tests: 12 unit tests incl. fixture, both priority directions, root/middle/last cancel, 3×10,000 seeded ops vs a naive model with H1/H2 asserted after **every** op, and a negative control that omits the index update (H2 fires).
Benchmark (MEASURED, seed 20261203, `andx-backend/evidence/dsa/bench.json`): at 100,000 live entries: insert 0.79 µs, reschedule 0.69 µs, cancel 0.59 µs, popDue 2.2 µs per entry; 10,000: 1.05/0.40/0.20/1.2 µs; counts: 100,000 reschedules, 100,000 cancel attempts (63,164 hits at n=100k). Churn on 10 ids: heap 6.7→6.8 MB from 100 k to 5 M updates. Peak RSS 134 MiB. One timing is not a Big-O proof — the invariants are.
Integration: failed scan range → `retry_jobs` row (`attempts`, `due_ms`) **before** `queue.upsert`; backoff `min(15 s, 500 ms·2^n)` with equal jitter, 6 attempts, then `dead` + `stale: RPC_RETRIES_EXHAUSTED`. Restart: `restore()` reloads pending rows.

## 4. Fundamental answers
**Q1 Atomicity/isolation.** `Store.commitRange` (`store.ts:76`) runs BEGIN…COMMIT: headers, events, balance/nonce updates, `total_liability` and the checkpoint become visible together or not at all (WAL commit record). If the checkpoint committed separately, a crash between the two leaves either *checkpoint ahead of data* (events permanently skipped, balances too low) or *data ahead of checkpoint* (replayed credit, unless inserts are idempotent). Writers use READ COMMITTED + `SELECT … FOR UPDATE` on the checkpoint row (serialises writers, `store.ts:65`) and compare-and-set the expected block/hash. Readers use REPEATABLE READ READ ONLY (`queries.ts:37,48`): one snapshot for checkpoint, canonicality check and rows.

**Q2 >2^53 end to end.** Test deposits `2^53+12345·10^9+7` wei: Solidity `uint256` → `Deposited` ABI word (32 bytes) → viem `bigint` → `NUMERIC(78,0)` → pg driver returns string (type parser pinned) → JSON `"amountWei":"9007199…"` → UI `BigInt`. A JS Number would round `2^53+1`. Typed hashing encodes `uint256` as a 32-byte word, so a rounded value yields a different digest and the signature would not verify; ABI/JSON semantics must agree on one exact integer. See `chain.test.ts` and `api.test.ts` (string on the wire asserted).

**Q3 Four notions.** *Owner nonce*: contract state in the signed message — prevents replay of an authorization; DB can only mirror it (`nonce` check in `apply`). *Tx-sender nonce*: the account's transaction counter, node-enforced, unrelated to the vault. *Idempotency*: processing the same event/request twice has one effect — a UNIQUE/PK **can** enforce this (`events` PK + `ON CONFLICT DO NOTHING RETURNING`). *Finality*: a chain-consensus property about reorg probability — a UNIQUE constraint **cannot** enforce it (a unique row can still be orphaned); we model it with confirmations + rollback. A UNIQUE constraint also cannot enforce "nonce = previous+1" (gap-free sequencing) without application logic.

**Q4 Queue.** H1/H2 above. `cancel(i)` moves the last node into slot *i* and sifts once; `upsert` locates by `pos` in O(1) then sifts ≤ height. Rescheduling is therefore O(log n) with no scan. If the moved node's index isn't updated (`IndexedPriorityQueue.ts:151`), `pos[moved.id]` still points at the old tail: a later `cancel(moved.id)`/`upsert` indexes a wrong or out-of-range slot — removing/overwriting a different entry or crashing, leaving `pos.size≠heap.length`. The negative-control test shows H2 failing.

**Q5 ERC-1271 / replicas.** For contract owners, `withdraw` would call `isValidSignature(digest, sig)` (staticcall, gas-capped) when `owner.code.length>0`, keeping the same digest, domain and nonce; the signature is no longer 65-byte ECDSA, validity may change over time (revocable), and the call is an extra reentrancy/griefing surface. API replicas are stateless readers of Postgres: scale horizontally behind a pooler. Indexer replicas must not write concurrently: one leader via advisory lock (`lock.ts`) + CAS; standbys poll the lock and take over. Design only.

## 5. Threat model
Assets: user vault balances (on-chain), integrity of the projection. Trusted: EVM, contract code, Postgres, the operator. Untrusted: clients, recipients (callbacks), browser, RPC. Read data is public on-chain; the API holds no private credential.
**Risk 1 — lying/single RPC.** Hash-linking and log↔header checks catch inconsistency, not a consistent lie → wrong balances shown (funds safe: the contract is truth, and the UI reads the nonce from chain before signing). Mitigation: ≥2 independent RPCs/quorum; residual: not implemented.
**Risk 2 — compromised browser / phishing.** A hostile page can change the displayed recipient before signing. Controls: typed-data (wallet shows fields), review screen, 15-minute deadline, per-owner nonce; residual: a compromised browser defeats any in-page review — hardware-wallet display is the real fix.
**Risk 3 — reorg > 3 / operator error.** Halts as `stale`; recovery is manual (`make reset` for the demo; production needs resync-from-deployment). Also: anvil hard-kill vs. DB divergence. Residual: no automated deep recovery. Also: per-IP rate limiting is spoofable behind proxies; no pause/upgrade (a bug is permanent).

## 6. Test matrix (command → result → evidence)
| Case | Command | Result |
|---|---|---|
| wrong signer/domain name/version/chain/contract; changed recipient/amount/deadline; malformed length; high-s; bad v; zero recovery; replay; deadline == block time and +1 s; zero/overdraft; callback re-entry; reverting recipient; 20 same-sig submitters; different sigs same nonce; two owners; >2^53 | `forge test` (`andx-solidity`) | 27/27 pass — `andx-solidity/evidence/contracts/forge-test.json` |
| Invariants: exact model of balances/nonces/liability, backing ≥ liability, at-most-once per owner/nonce, callback never re-enters; 3 owners, deposits, valid+7 invalid modes, warps, callback receiver | forge, 128 runs × 64 depth | 5/5 pass; **successes recorded**: 13,729 deposits, 5,185 withdrawals, 1,460 callback payouts, 1,481 rejected payouts; every run had ≥1 success — `andx-solidity/evidence/contracts/invariant-summary.json` |
| **Mutation** (nonce increment removed) | `andx-solidity/scripts/mutation.sh` | **killed**: 6 unit + 1 invariant fail; source restored — `andx-solidity/evidence/contracts/mutation.txt` |
| duplicate+reversed logs; RPC timeout/429; bounded retries→dead; restart with pending retry; inconsistent header/log/parent/tip; log outside range; partial-range failure leaves nothing; stale-writer fencing; 2nd indexer refused; synthetic db refused | backend vitest | pass — `andx-backend/evidence/backend/vitest.json` |
| `reorg.json` symbolic oracle (A→B, replay twice, t2 canonical once, t3 orphaned, cursor `CURSOR_REORG`); depth 1/2/3; depth 4 → stale; replacement reusing a tx | backend vitest | pass |
| **Real chain**: `evm_snapshot`/`evm_revert` + replacement blocks (3 blocks incl. a withdrawal) | `chain.test.ts` | rolls back, projection == contract state, old cursor → 409 |
| **Real process SIGKILL ×5** during chain activity (3-block ranges) | `crash.test.ts` | no missing/duplicate event, checkpoint == data |
| 20 same-signature submitters (distinct funded EOAs) on anvil; 3 different signatures one balance | `chain.test.ts` | exactly 1 success, 19 reverted receipts; recipient delta == 1 payout; aggregate ≤ deposits |
| API: limit/address/query bounds, 200 parallel reads, cursor tamper/foreign/forged/pruned, pagination while new blocks arrive, 429, health 503 before migrations, XSS string | `api.test.ts` | pass |
| Web: money exactness, state machine (reverted ≠ success, epoch invalidation, reorged), CURSOR_REORG restart, wrong chain, account/chain change drops review, hostile text inert, stale banner | web vitest (18) | pass |
| Browser E2E: deposit → review → EIP-712 sign → **submit from a different account** → settled | `andx-frontend/e2e/flow.spec.mjs` (`make e2e`) | PASS — `andx-frontend/evidence/e2e/` |

## 7. Performance (synthetic dataset: 10,000 accounts × 10 events = 100,000; separate DB, `synthetic:true`; same API code/index)
| Run | Status | Result (steady phase) |
|---|---|---|
| 100 VUs, 60 s steady (history+account) | **MEASURED** | 1,203 reqs ≈ 20/s; history p50/p95/p99 = 2.2/3.7/5.8 ms, account 2.0/3.1/4.1 ms; 0 failed; semantic checks 1,451/1,451 ✔ targets met (p95 ≤ 300 ms, p99 ≤ 1 s) |
| 100 req/s × 60 s (open model, 200 pre-VUs) | **MEASURED** | 6,001 reqs; p95 2.1 ms, p99 3.6 ms; 0 failed; dropped_iterations 0 |
| 2,000 req/s × 60 s (capacity investigation) | **MEASURED** | 119,993 reqs @ 1,999.8/s; p95 8.6 ms; history p99 53 ms, max 462 ms; 0 failed; dropped 0 |
| 1,000 and 10,000-VU stages | **NOT RUN** | configured (`PROFILE=full`) |
| Reconnect burst, 1,000 clients (and 100) | **MODELLED** | fixed 100 ms retries: 63,000 requests (peak 10,000/s); backoff+full jitter+single loop: 5,957 (2,872/s); duplicate loops multiply load (`andx-backend/evidence/load/reconnect-sim.json`) |
Resource attribution (2,000/s run, % of one core, host sampler): k6 113, Postgres 68, API node 45 — no component saturated 4 cores; the **generator was the largest consumer**. Measured: p99 grows to 53 ms (1 ms median) while Postgres is the busiest server process. Supported improvement: `EXPLAIN` shows planning 0.57 ms vs execution 0.13 ms, so named prepared statements and a one-statement account read would cut per-request DB work (not yet implemented or measured). Limit of evidence: generator, API and DB share one 4-vCPU VM over loopback — not a 10,000-user proof.
**Scaling note.** 10,000 VUs × one request per (response+think ≈ 5 s) ≈ **2,000 req/s** offered; at the measured ~8 ms p95 under that load the headroom is plausible but unproven. Pool of 40 connections ≫ need at ~1 ms queries; `connectionTimeoutMillis` 2 s turns saturation into fast `503 OVERLOADED` + `Retry-After` (backpressure), plus per-IP 429. Caching: responses are `no-store` today; a 1–2 s shared cache keyed by `(address, indexedBlock)` would absorb repeats safely because freshness is bounded by `indexedBlock/stale`. Indexes: history index serves the cursor scan without sort; `accounts` PK lookup. Observability: `checkpoint_lag`/`retry_scheduled`/`rollback` logs; `/health` shows lag, heartbeat, retries. Retry amplification: `Retry-After`, client backoff+jitter, one loop. Chain settlement (2 s blocks) is independent of HTTP reads, which hit only Postgres. API replicas scale horizontally; **one** indexer writer owns the checkpoint (advisory lock + CAS), standbys can take over. Recovery: restart is safe by construction (idempotent commit). Multiple load generators: disjoint `ID_OFFSET` ranges summing to 10,000 VUs; merge raw samples, never average percentiles.

## 8. Most important remaining limitation
Single trusted RPC and manual recovery from a > 3-block reorg: a quorum of RPCs and an automated resync-from-deployment (rebuild projection from `deploymentBlock` into a shadow namespace, then swap) are the next fixes. Second: the Docker stack must be run once end to end before relying on it.
