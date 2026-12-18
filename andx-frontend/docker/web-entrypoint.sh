#!/bin/sh
# Writes /config.json for the SPA. Vault address comes from $VAULT_ADDRESS (preferred) or a mounted /data/deployments.json.
set -eu
vault="${VAULT_ADDRESS:-}"
f=/data/deployments.json
if [ -z "$vault" ] && [ -s "$f" ]; then vault=$(sed -n 's/.*"contract": *"\(0x[0-9a-fA-F]*\)".*/\1/p' "$f" | head -1); fi
[ -n "$vault" ] || echo "WARNING: no VAULT_ADDRESS / deployments.json; the UI cannot deposit or withdraw" >&2
cat > /usr/share/nginx/html/config.json <<JSON
{"vault":"$vault","chainId":31337,"apiUrl":"${PUBLIC_API_URL:-http://127.0.0.1:8081}","rpcUrl":"${PUBLIC_RPC_URL:-http://127.0.0.1:8545}"}
JSON
