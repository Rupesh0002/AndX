# AI_USAGE

**Tools and versions:** Claude Code (Anthropic CLI agent, model `claude-sonnet-5-5`) was used throughout, driven by the task files in
`ANDX-Fullstack-Blockchain-24h.zip`. Claude produced the large majority of the code, tests, scripts and documentation text. Foundry, anvil, PostgreSQL 16,
k6 and Playwright were used as ordinary tools (Foundry 1.11.0 and PostgreSQL 16.16 on the candidate's Windows machine; Foundry 1.5.1 in the original build environment).

**Who decided and who wrote what:**
- **Backend:** the candidate decided the flow and how the backend should run: it only listens to the contract's events through the RPC and contract address set in `.env`,
  stores them in PostgreSQL, serves them through the API, and starts with one command. Claude wrote the backend code.
- **Contract:** the candidate decided how deployment should work: contracts are deployed only from the contract project (a Foundry script in `andx-solidity`) and never from the backend,
  one env file per project selects the chain, and Polygon Amoy is the live testnet. Claude wrote the deploy script, and the candidate verified it (dry run, then the live Amoy deployment).
- **Frontend:** the candidate described the user flow and what would make the UI more user-friendly: deposit with MetaMask, and withdraw by signing for a different recipient address.
  The candidate also tested the app on Amoy and reported the failures that led to fixes (see corrections below). Claude wrote the frontend code and the styling.

**Areas assisted:** contract, tests/invariants, indexer, API, retry queue, web app, load tooling, Docker files, report and docs. The candidate must be able to
explain and modify all of it in the walkthrough; AI authorship does not reduce that duty.

**External code / libraries and licenses:** viem (MIT), fastify + @fastify/rate-limit (MIT), pg (MIT), React (MIT), Vite/Vitest (MIT),
forge-std 1.18.0 (MIT/Apache-2.0, vendored under `andx-solidity/lib`), k6 starter script from the assessment package (unchanged, in `andx-backend/load/`).
Not used: OpenZeppelin (ECDSA checks are written inline around the `ecrecover` precompile; no custom cryptographic primitive). The
priority queue is written from scratch (no heap/PQ package). The Anvil dev private keys in tests are the public, well-known test keys; the Amoy deployer key is a separate
throwaway testnet key kept only in an ignored `.env` file.

**Suggestions verified / corrected (real events):**
1. *Corrected:* first draft of the real-chain test assumed `viem.getBlockNumber()` was live. The test showed the indexer idle at a stale head;
   viem caches `eth_blockNumber` for ~4 s by default. Fixed with `cacheTime: 0` in `chain/rpc.ts`.
2. *Corrected:* the rate limiter was registered without `await`, so routes declared afterwards were not covered; the 429 test caught it.
3. *Corrected:* in Foundry tests, computing the signature after `vm.expectRevert` silently consumed the expectation — 7 tests failed for the wrong reason until signatures were computed first.
4. *Corrected (Windows):* a "run as script" check compared `import.meta.url` to `file://${argv[1]}`, which never matches on Windows, so a script silently did nothing; fixed with `pathToFileURL`. Backend tests also read `process.env` directly and ignore `.env`, so they failed DB auth until the variables were exported.
5. *Corrected (live Amoy run):* the indexer fetched block headers one at a time (~240 ms each on a public RPC, about 2 minutes per 500-block batch), so it could not catch up. Headers are now fetched in parallel chunks with the same strict in-order hash-linkage checks (about 10x faster, measured).
6. *Corrected (candidate's bug report):* the withdraw step failed with "HTTP request failed". The page's Content-Security-Policy only allowed connections to localhost, so it blocked the Amoy RPC read of the nonce; the configured RPC URL is now allowed in the policy.
7. *Rejected:* making the deep-reorg path "recover automatically": left as stale+halt per the brief, documented as the top residual risk.

**Independent validation:** contract behaviour is checked against an independent EIP-712 digest implementation in the test (not the contract's own
`digest`), a mutation run proves the suite fails when the nonce increment is removed, projection is compared with on-chain `balances/nonces/totalLiability`
after a real snapshot/revert reorg and after SIGKILLs, and measurements come from raw k6 output analysed by `andx-backend/load/analyze.mjs`.
Re-run on the candidate's Windows machine: `forge test` 28/28 (27 unit + invariant suite), frontend 18/18, backend unit and scripted-chain tests passing.
Live on Polygon Amoy: the vault was deployed from `andx-solidity`, and a deposit made with real MetaMask was indexed and shown in the UI end to end.

**Not independently validated:** the Docker stack (never executed), the real-chain backend tests on Windows (local `anvil.exe` is blocked by a Windows policy, so they were not re-run there),
the withdrawal signing and submission on Amoy with MetaMask (retest pending after the policy fix above), and anything at 1,000+ VUs.
