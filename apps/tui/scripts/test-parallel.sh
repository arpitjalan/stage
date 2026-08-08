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
# Budgets are SMALL on purpose. Measured across an instrumented 16-shard run
# (3,241 waits): every wait that was going to succeed did so within 71 attempts,
# while every timeout burned its whole budget. Waiting longer buys no passes —
# it only makes failures slower. Deliberately NO --retry: it doubles the cost of
# a real failure and a retried-but-passed test is silent in the tally, which is
# the signal that found three real bugs. `--rerun-each=N` hunts flakes on
# purpose instead.
# The invariant: bun's ceiling must EXCEED the largest harness wait, or a test
# is killed mid-wait and reports a bare timeout instead of the wait's own
# "waitFor(<label>) timed out; last frame:" — which is the whole diagnosis.
# Derived from the budget so the two cannot drift apart again (they had: a 48s
# wait under a 30s ceiling, measured dying at exactly 30,036ms).
MAX_WAIT_ATTEMPTS=150
TEST_TIMEOUT=$(( MAX_WAIT_ATTEMPTS * STAGE_TEST_WAIT_SCALE * 30 * 3 / 2 ))

# A whole-run deadline, because an overrun is never just slowness here: the
# suite lands in ~170s, and the way it blows past that is a WEDGE — one test
# leaking a blocked git write parks the module-global mutation queue, and every
# later enqueue in that shard's process then burns its full 30s timeout
# (d453872). Agents run this gate inside a 5-minute tool budget, where a hang
# costs the whole run rather than one red line, so fail loudly at 4m40 instead.
DEADLINE_SECS="${TEST_DEADLINE_SECS:-280}"

pids=()
for s in $(seq 0 $((WORKERS - 1))); do
  [ -f "$shard_dir/$s" ] || continue
  # shellcheck disable=SC2046
  bun test --timeout "$TEST_TIMEOUT" $(cat "$shard_dir/$s") > "$shard_dir/$s.log" 2>&1 &
  pids+=($!)
done

timed_out="$shard_dir/timed-out"
# SIGKILL, not TERM: `bun test` IGNORES SIGTERM mid-run (probed — the shard
# kept going and the deadline did nothing), which is the whole reason this
# watchdog needs a signal the runner cannot decline.
( sleep "$DEADLINE_SECS"; : > "$timed_out"; kill -9 "${pids[@]}" 2>/dev/null ) &
watchdog=$!

status=0
for idx in "${!pids[@]}"; do
  if ! wait "${pids[$idx]}"; then
    status=1
  fi
done
kill "$watchdog" 2>/dev/null
wait "$watchdog" 2>/dev/null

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

# The failing tests BY NAME, last so the replay above cannot bury them and a
# `tail`ed gate log still carries them. bun prints "(fail) <name>" per failure
# and nothing per pass, so this is the whole list — and it is printed on the
# deadline path too, where the shard that died still names what it managed to
# fail on the way.
failing=$(
  for s in $(seq 0 $((WORKERS - 1))); do
    [ -f "$shard_dir/$s.log" ] || continue
    grep '^(fail)' "$shard_dir/$s.log" | sed "s/^/shard $s: /"
  done
)
if [ -n "$failing" ]; then
  echo "=== FAILING TESTS ==="
  echo "$failing"
fi

if [ -f "$timed_out" ]; then
  status=1
  echo "=== GATE ABORTED after ${DEADLINE_SECS}s — treat this as a FAILURE, not slowness ==="
  echo "The suite finishes in ~170s, so an overrun means something is STUCK:"
  echo "the usual cause is a test leaving a git write in flight, which parks"
  echo "the mutation queue for every later file in that shard's process."
  # Counted, not collected: an empty array expanded under `set -u` is fatal on
  # bash 3.2 (macOS ships it), and the deadline CAN land as the last shard
  # finishes.
  unfinished=0
  for s in $(seq 0 $((WORKERS - 1))); do
    [ -f "$shard_dir/$s" ] || continue
    grep -q "^Ran " "$shard_dir/$s.log" 2>/dev/null || unfinished=$((unfinished + 1))
  done
  if [ "$unfinished" -eq "$WORKERS" ]; then
    # Nothing finished, so nothing points at one bad file: that reads as a
    # machine too slow (or a deadline set too low) rather than a wedge.
    echo "every shard was still running — if this box is genuinely that slow,"
    echo "raise the budget with TEST_DEADLINE_SECS=<seconds>."
  else
    # A killed shard's log stops mid-run, so name its FILES — that is the
    # search space for the wedge, and the shard dir is gone once this exits.
    for s in $(seq 0 $((WORKERS - 1))); do
      [ -f "$shard_dir/$s" ] || continue
      if ! grep -q "^Ran " "$shard_dir/$s.log" 2>/dev/null; then
        echo "shard $s DID NOT FINISH: $(tr '\n' ' ' < "$shard_dir/$s")"
      fi
    done
  fi
fi
exit $status
