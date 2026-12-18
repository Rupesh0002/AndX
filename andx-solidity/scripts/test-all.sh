#!/usr/bin/env bash
# Unit + stateful invariants (128 runs x 64 depth, foundry.toml) + deliberate mutation. Evidence -> evidence/contracts/
set -uo pipefail
cd "$(dirname "$0")/.."
mkdir -p evidence/contracts; rm -f evidence/contracts/invariant-action-counts.jsonl
FAIL=0
forge test --offline --json > evidence/contracts/forge-test.json || FAIL=1
node scripts/summarize-invariants.mjs || FAIL=1      # before the mutation run (which appends failing-run lines)
scripts/mutation.sh | tail -3 || FAIL=1
exit $FAIL
