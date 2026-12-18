#!/usr/bin/env bash
# Deliberate mutation test: remove the nonce increment, prove the suite FAILS, restore.
set -uo pipefail
cd "$(dirname "$0")/.."
command -v forge >/dev/null || { echo "forge not found on PATH" >&2; exit 2; }
SRC=src/AndxVault.sol
OUT=evidence/contracts/mutation.txt
mkdir -p evidence/contracts
cp "$SRC" "$SRC.orig"
trap 'mv -f "$SRC.orig" "$SRC"; rm -rf cache/invariant' EXIT   # restore source; drop persisted failing sequences
grep -q 'nonces\[auth.owner\] = n + 1;' "$SRC" || { echo "mutation anchor missing" >&2; exit 2; }
sed -i 's/nonces\[auth.owner\] = n + 1;/\/\/ MUTATION: nonce increment removed/' "$SRC"
{
  echo "mutation: removed 'nonces[auth.owner] = n + 1;' from AndxVault.withdraw"
  forge test --offline 2>&1 | grep -E "^\[FAIL|Suite result|Encountered" | head -20
} > "$OUT.tmp"
if ! grep -q "Suite result" "$OUT.tmp"; then echo "no test output: forge did not run" >&2; exit 2
elif grep -q "FAIL" "$OUT.tmp"; then echo "RESULT: mutation KILLED (tests failed as required)" >> "$OUT.tmp"; RC=0
else echo "RESULT: mutation SURVIVED (suite is too weak)" >> "$OUT.tmp"; RC=1; fi
mv "$OUT.tmp" "$OUT"; cat "$OUT"
exit $RC
