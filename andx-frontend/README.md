# andx-frontend — React + viem single-screen app

Connect wallet -> chain/account/vault balance -> deposit -> review (recipient, amount, chain, fee) -> sign EIP-712 `Withdraw` -> submit
(from the same or a *different* account) -> reconciliation. Handles rejected signature, wrong chain, insufficient balance, pending,
reverted receipt, stale indexer; any wallet account/chain change drops all outstanding state (epoch counter).
Success path: `pending -> included -> reconciled (API saw the same blockHash) -> settled (>=2 confirmations)`; never labelled "final".

Depends only on the **backend API** (default `http://127.0.0.1:8081`) and a JSON-RPC node (`http://127.0.0.1:8545`) plus the deployed vault address.

## Run
```bash
npm ci
VITE_VAULT_ADDRESS=0x<vault> VITE_API_URL=http://127.0.0.1:8081 VITE_RPC_URL=http://127.0.0.1:8545 npm run dev
# open http://127.0.0.1:5173/?demo=1   (?demo=1 offers the TEST-ONLY demo wallet: public Anvil keys, chain 31337 only)
npm test            # 18 tests
npm run build       # production bundle in dist/
cd e2e && npm ci && npx playwright install chromium && WEB_URL=http://127.0.0.1:5173 node flow.spec.mjs   # real-browser flow
```
The vault address is printed by the backend's `npm run deploy` (`deployments.json`).
Docker (untested by the author): `VAULT_ADDRESS=0x… docker compose up -d --build` -> http://127.0.0.1:8080/?demo=1 (runtime `config.json`).
Evidence: `evidence/e2e/` (passed against the separate backend + anvil), `evidence/web/vitest.json`.
