# andx-backend — API, indexer, scheduler (Node + TypeScript + PostgreSQL)

Projects `AndxVault` chain events into Postgres and serves them read-only. Independent of the other two projects: it only needs
`artifacts/AndxVault.json` (ABI + bytecode, produced by **andx-solidity** with `make artifacts`; a copy is included) and a JSON-RPC chain.

```
src/api/        Fastify API: /health, /v1/accounts/:address[/history], HMAC snapshot cursors, rate limit
src/indexer/    range scan -> validate -> ONE tx commit, reorg <=3, retry via custom queue, advisory-lock single writer
src/scheduler/  IndexedPriorityQueue (from scratch)      src/dsa/  adapter (make dsa) + benchmark
src/scripts/    deploy, seed (demo), seedPerf (SYNTHETIC 10k accounts / 100k events)
migrations/     SQL     test/  unit + Postgres + real anvil reorg + SIGKILL crash tests     load/  k6, analysis, reconnect model
```

## Run without Docker (what was actually tested)
Prereqs: Node 22, PostgreSQL 16, Foundry `anvil`.
```bash
npm ci
export DATABASE_URL=postgres://andx:andx@127.0.0.1:5432/andx RPC_URL=http://127.0.0.1:8545 DEPLOYMENTS_FILE=./deployments.json
anvil --chain-id 31337 --block-time 2 &            # chain
npm run deploy                                      # deploys, writes deployments.json
npm run indexer &  API_PORT=8081 npm run api &      # single indexer writer + API
npm run dsa                                         # JSON-lines scheduler adapter
```
Tests: start Postgres (superuser `andx`/`andx`) and **a plain anvil** (no `--block-time`), then
`TEST_ADMIN_DATABASE_URL=postgres://andx:andx@127.0.0.1:5432/postgres RPC_URL=http://127.0.0.1:8545 bash scripts/test-all.sh`
→ 51 tests + DSA fixture. Evidence: `evidence/`.

## Docker (written, NOT executed by the author — no Docker daemon was available)
`make up | seed | test | dsa | load | down | reset` (see `Makefile`). Ports bound to 127.0.0.1: API 8081, anvil 8545, Postgres 5432.
`make reset` destroys this project's volumes. Versions pinned: Node 22.14.0, Postgres 16.6, Foundry v1.5.1 (sha256), k6 0.55.0.

## Notes
All keys are TEST-ONLY (public Anvil keys). `CURSOR_SECRET`/DB password are dummies. Deep reorg (>3) => `stale` + halt (manual recovery).
The API sends `access-control-allow-origin: *` (public read data) so the separate frontend can call it.
Load results (MEASURED, single 4-vCPU machine, loopback): see `../REPORT.md` section 7 and `evidence/load/`.
