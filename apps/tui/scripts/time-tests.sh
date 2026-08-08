#!/usr/bin/env bash
# Regenerate scripts/test-timings.tsv — the per-file cost table the gate's LPT
# balancer sorts by. Takes ~4 min.
#
# Files are timed one per process, 5 at a time: same worker count and same
# STAGE_* env as the real gate, so the numbers carry the same contention the
# balancer is scheduling around. Timing them inside a shard instead would be
# more faithful still, but bun reports per-process totals, not per-file ones.
#
# Run after adding or substantially changing tests. Staleness is not a failure:
# an untimed file falls back to a test-count estimate (see test-parallel.sh).
set -uo pipefail
cd "$(dirname "$0")/.."

WORKERS="${1:-5}"
OUT="scripts/test-timings.tsv"
TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT

export STAGE_TEST_WAIT_SCALE=4
export STAGE_NO_HOST=1
export STAGE_HOST_SUBMIT_SETTLE_MS=0

# Same enumeration as the gate — see test-parallel.sh for why --others is here.
files=$(
  {
    git ls-files '*.test.ts' '*.test.tsx'
    git ls-files --others --exclude-standard '*.test.ts' '*.test.tsx'
  } | sort -u
)

time_one() {
  local f="$1" start end
  start=$(perl -MTime::HiRes=time -e 'printf "%.0f", time*1000')
  bun test --timeout 27000 "$f" >/dev/null 2>&1
  end=$(perl -MTime::HiRes=time -e 'printf "%.0f", time*1000')
  printf '%s\t%s\n' "$f" "$(( end - start ))" >> "$TMP"
}
export -f time_one
export TMP

printf '%s\n' "$files" | xargs -P "$WORKERS" -I{} bash -c 'time_one "$@"' _ {}

# Sorted by path so a regeneration diffs as changed COSTS, not reordered rows.
sort -t"$(printf '\t')" -k1,1 "$TMP" > "$OUT"
echo "wrote $OUT ($(wc -l < "$OUT" | tr -d ' ') files)"
