#!/usr/bin/env bash
# Bounded load run with evidence capture. Never defaults to 10,000 VUs.
#   PROFILE=baseline|arrival|arrival-capacity|full   TARGET=http://127.0.0.1:8081   K6=k6
# Writes evidence/load/<profile>.{summary.json,raw.json.gz,stdout.txt,resources.csv,meta.json}
set -uo pipefail
cd "$(dirname "$0")"
PROFILE="${PROFILE:-baseline}"
TARGET="${TARGET:-http://127.0.0.1:8081}"
K6="${K6:-k6}"
OUT="../evidence/load"; mkdir -p "$OUT"
[ "$PROFILE" = "full" ] && [ "${CONFIRM_FULL:-0}" != "1" ] && { echo "PROFILE=full is the 10,000-VU ramp (~8.5 min). Re-run with CONFIRM_FULL=1 if your machine can take it." >&2; exit 2; }
curl -fsS "$TARGET/health" >/dev/null || { echo "target $TARGET not healthy" >&2; exit 3; }

# resource sampler: 1 Hz CPU% (100 = one core) + RSS of k6 / node / postgres (host-level; in Docker use `docker stats`)
node sample.mjs > "$OUT/$PROFILE.resources.csv" &
SAMPLER=$!
trap 'kill $SAMPLER 2>/dev/null' EXIT

{
  echo "{"
  echo "  \"profile\": \"$PROFILE\", \"target\": \"$TARGET\", \"k6\": \"$($K6 version | head -1)\","
  echo "  \"commit\": \"$(git -C .. rev-parse --verify -q HEAD || echo uncommitted)\","
  echo "  \"startedAt\": \"$(date -u +%FT%TZ)\","
  echo "  \"os\": \"$(uname -srm)\", \"cpus\": $(nproc), \"memTotalMiB\": $(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo),"
  echo "  \"cpuModel\": \"$(grep -m1 'model name' /proc/cpuinfo | cut -d: -f2 | xargs)\","
  echo "  \"dataset\": \"synthetic: 10,000 accounts x 10 deposits = 100,000 events (backend/src/scripts/seedPerf.ts)\","
  echo "  \"env\": \"$*\""
  echo "}"
} > "$OUT/$PROFILE.meta.json"

$K6 run -e ROLE=fullstack -e TARGET="$TARGET" -e PROFILE="$PROFILE" ${K6_ARGS:-} \
  --out json="$OUT/$PROFILE.raw.json" --summary-export="$OUT/$PROFILE.summary.json" read-workload.js 2>&1 | tee "$OUT/$PROFILE.stdout.txt" | grep -v -E '^(running|reads )' | tail -45
RC=${PIPESTATUS[0]}
gzip -f "$OUT/$PROFILE.raw.json"
echo "k6 exit code: $RC (nonzero = a threshold was missed; evidence is retained either way)" | tee -a "$OUT/$PROFILE.stdout.txt"
exit $RC
