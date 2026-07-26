#!/usr/bin/env bash
# Parallel test runner: shards test files across N plain `bun test`
# processes. NOT `bun test --parallel` — its --isolate worker mode breaks
# @opentui/core's bundled native-package init (TDZ crash) and the fff FFI
# client (getSearchClient comes up null), so every TUI/fff file fails
# deterministically there. Plain child processes load modules normally.
#
# Sharding: files are listed in descending directory cost (flows > other
# TUI tests > core > rest — measured 2026-07-18) and dealt round-robin, an
# LPT-ish balance without a maintained timing table. The PTY smoke test is
# PINNED to shard 0: its beforeAll builds dist/stage, and two shards
# building at once would race the same output path.
set -uo pipefail
cd "$(dirname "$0")/.."

WORKERS="${1:-5}"

# Descending-cost order; `sort -u` inside each group keeps runs stable.
# git-ls'd groups list BOTH tracked and untracked-but-not-ignored files
# (`--others --exclude-standard`): a freshly added *.test.ts must be in the
# gate before it is committed, and plain `git ls-files` silently drops it.
# --exclude-standard still keeps node_modules (gitignored) out.
files=$(
  {
    ls test/flows.*.test.tsx | sort
    ls test/*.test.tsx | grep -v '^test/flows\.' | sort
    { git ls-files 'src/core/*.test.ts'
      git ls-files --others --exclude-standard 'src/core/*.test.ts'; } | sort -u
    { git ls-files '*.test.ts' '*.test.tsx'
      git ls-files --others --exclude-standard '*.test.ts' '*.test.tsx'; } \
      | grep -vE '^(test/|src/core/)' | sort -u
  }
)

# Deal round-robin into per-shard lists; PTY pinned to shard 0.
shard_dir=$(mktemp -d)
trap 'rm -rf "$shard_dir"' EXIT
echo "test/pty/smoke.test.ts" > "$shard_dir/0"
i=1
while IFS= read -r f; do
  [ "$f" = "test/pty/smoke.test.ts" ] && continue
  echo "$f" >> "$shard_dir/$((i % WORKERS))"
  i=$((i + 1))
done <<< "$files"

# Contention slows every poll AND the git work being polled for — scale the
# harness's attempt budgets so timing waits don't starve (see harness.tsx),
# and raise bun's per-test ceiling to match (default 5000ms sits BELOW the
# scaled wait budget, so starved-but-recovering tests would be killed
# mid-wait). Green tests stop polling early; only real failures pay.
export STAGE_TEST_WAIT_SCALE=4
# No agent host of ANY kind for ANY shard, including the PTY layer — that one
# runs the real binary, which does run main.tsx and would otherwise inherit the
# developer's live herdr OR cmux socket. See test/harness.tsx for what a stray
# `s` would do. The PTY suite sets this per-launch too: it imports test/fixtures
# directly, so the harness's module-scope guard never runs for it.
export STAGE_NO_HOST=1
# The send path waits for the agent to commit its paste before pressing Enter
# (src/host/herdr.ts). Ordering is awaited, not timed, so tests need no wait.
export STAGE_HOST_SUBMIT_SETTLE_MS=0
TEST_TIMEOUT=30000

pids=()
for s in $(seq 0 $((WORKERS - 1))); do
  [ -f "$shard_dir/$s" ] || continue
  # shellcheck disable=SC2046
  bun test --timeout "$TEST_TIMEOUT" $(cat "$shard_dir/$s") > "$shard_dir/$s.log" 2>&1 &
  pids+=($!)
done

status=0
for idx in "${!pids[@]}"; do
  if ! wait "${pids[$idx]}"; then
    status=1
  fi
done

# One combined tally; on failure, replay the failing shard's log.
for s in $(seq 0 $((WORKERS - 1))); do
  [ -f "$shard_dir/$s.log" ] || continue
  if grep -qE "^ [0-9]+ fail|error:" "$shard_dir/$s.log" && ! grep -qE "^ 0 fail" "$shard_dir/$s.log"; then
    echo "=== shard $s FAILED ==="
    cat "$shard_dir/$s.log"
  else
    tail -4 "$shard_dir/$s.log" | grep -E "pass|fail|Ran" | head -3 | sed "s/^/shard $s: /"
  fi
done
exit $status
