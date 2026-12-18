#!/usr/bin/env bash
# Backend suite: unit + Postgres integration + real-chain (anvil snapshot/revert reorg) + SIGKILL crash recovery + DSA fixture.
# Needs PostgreSQL (TEST_ADMIN_DATABASE_URL) and an anvil chain WITHOUT interval mining (RPC_URL). Evidence -> evidence/backend/
set -uo pipefail
cd "$(dirname "$0")/.."
mkdir -p evidence/backend
FAIL=0
EVIDENCE_JSON=evidence/backend/vitest.json npx vitest run || FAIL=1
bash scripts/dsa-fixture-check.sh || FAIL=1
exit $FAIL
