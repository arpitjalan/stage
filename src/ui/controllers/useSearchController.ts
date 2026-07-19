import { useEffect, useRef, useState } from "react";
import { activeSearchClient, type GrepHit } from "../../search/fffClient";
import type { ListPanelId } from "../panels";

// Live grep debounce. searchGrepAsync runs the blocking FFI grep (7–161ms at
// 10k files) in a WORKER thread — the render thread never blocks on it — but the
// debounce still earns its keep: it coalesces bursts into one query per pause so
// the worker isn't spammed. A keystroke after ≥LEADING_QUIET_MS of quiet fires
// immediately (the common "type a bit, pause, read" rhythm feels instant), while
// keystrokes inside a burst schedule a single TRAILING_MS-delayed call — one grep
// per pause, not per key. The worker's own 150ms budget bounds each call.
// Both constants must exceed the inter-keystroke interval for coalescing to
// engage at normal typing (~150-250ms/char): the quiet window decides which
// BRANCH a keystroke takes, and the trailing delay decides whether the timer
// survives to the next keystroke. 100/50 left same-cadence typing on the
// leading branch — one grep per key, exactly what this debounce exists to
// avoid on budget-bound queries. A deliberate pause (>200ms) still fires
// instantly; a burst settles one trailing grep ~150ms after the last key.
const LEADING_QUIET_MS = 200;
const TRAILING_MS = 150;

/**
 * The fff search domain: the Search panel's grep hits, the shared engine
 * warm-up, and the "is fff serving this filter" flags the shell's cursor
 * resets and visibleItems narrowing key off. The engine itself stays lazy —
 * nothing here creates a client (getSearchClient is the filter-open path);
 * a null client degrades every consumer honestly.
 */
export function useSearchController(
  root: string,
  inputs: {
    /** The Search panel's `/` query (panelFilters.search). */
    searchQuery: string;
    explorerQuery: string;
    filesQuery: string;
    filterEditing: ListPanelId | null;
    /** A revision lens pins the explorer to a commit tree — fff searches
     *  the WORKTREE, so the lens filter never gets engine service. */
    explorerLensActive: boolean;
    /** A monotonic counter that advances ONLY on refreshes carrying a
     *  working-tree file write (worktreeTouched) — the one-watcher rule, but
     *  GATED: a commit/stage/fetch alters .git, not the files fff indexes, and
     *  must not pay a ~0.5s native rescan. A file save (worktree burst) and a
     *  checkout/reset/merge (mixed burst) both change indexed contents and bump
     *  it. Each bump re-walks the fff index and, once the rescan lands,
     *  re-derives whatever is searching against the fresh contents. */
    reindexToken: number;
  },
) {
  // A completed scan (initial warm-up OR a refresh rescan) re-derives whatever
  // is searching against the full index.
  const [scanVersion, setScanVersion] = useState(0);
  const scannedRootsRef = useRef(new Set<string>());

  // ── Live grep: the Search PANEL's `/` input is the query. ─────────────
  const searchQuery = inputs.searchQuery.trim();
  const [searchHits, setSearchHits] = useState<GrepHit[]>([]);
  // Timestamp of the last FFI grep, so the effect can tell a fresh keystroke
  // (fire now) from a burst (debounce). Not state: it must not re-trigger.
  const lastGrepAtRef = useRef(0);
  useEffect(() => {
    if (searchQuery === "") {
      // Clearing is instant — never make the panel linger on stale hits.
      setSearchHits([]);
      return;
    }
    const client = activeSearchClient(root);
    if (!client) {
      setSearchHits([]); // no fallback: the panel's empty text says so
      return;
    }
    // Staleness: a superseded query's async result must never overwrite a newer
    // one's. The cleanup flips `cancelled`, so only the latest effect run's
    // response lands (the worker also tags replies by id, but this guard is what
    // makes "keep only the latest" hold across the async hop).
    let cancelled = false;
    const run = () => {
      lastGrepAtRef.current = Date.now();
      void client
        .searchGrepAsync(searchQuery, 100)
        .then((outcome) => {
          if (!cancelled) {
            setSearchHits(outcome.ok ? outcome.hits : []);
          }
        })
        // The client's contract is never-reject, but this runs off the render
        // path where an unhandled rejection is a silent bug — belt over trust.
        .catch(() => {
          if (!cancelled) {
            setSearchHits([]);
          }
        });
    };
    if (Date.now() - lastGrepAtRef.current >= LEADING_QUIET_MS) {
      run();
      return () => {
        cancelled = true;
      };
    }
    const timer = setTimeout(run, TRAILING_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // scanVersion: a completed (re)scan re-runs against the fuller index.
  }, [searchQuery, root, scanVersion]);

  const explorerFffServed =
    inputs.explorerQuery.trim() !== "" &&
    !inputs.explorerLensActive &&
    activeSearchClient(root) !== null;
  const filesFffServed = inputs.filesQuery.trim() !== "" && activeSearchClient(root) !== null;

  // The warm-up subscription: while anything is searching (the grep panel, or
  // an fff-served filter), a completing scan bumps the version so hits
  // re-derive against the full index.
  const searchOpen =
    inputs.filterEditing === "search" ||
    searchQuery !== "" ||
    inputs.filterEditing === "explorer" ||
    inputs.filterEditing === "files" ||
    inputs.explorerQuery.trim() !== "" ||
    inputs.filesQuery.trim() !== "";
  useEffect(() => {
    if (!searchOpen) {
      return;
    }
    const client = activeSearchClient(root);
    if (!client || scannedRootsRef.current.has(root)) {
      return;
    }
    let cancelled = false;
    void client.scanned.then(() => {
      scannedRootsRef.current.add(root);
      // Re-derive hits: the warm-up search may have answered from a partial
      // index (searches during scan are legitimate, just incomplete).
      if (!cancelled) {
        setScanVersion((version) => version + 1);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [searchOpen, root]);

  // Reindex freshness (the one-watcher rule, GATED on worktree writes): a
  // working-tree change re-walks the fff index. reindex() leaves the index
  // transiently EMPTY while the background rescan runs, so a grep issued right
  // after can see 0 hits — its promise resolves only once the rescan LANDS, and
  // we bump scanVersion then to re-derive against fresh contents. A refresh must
  // never surface a search-engine hiccup: reindex swallows its own errors and
  // never rejects. A commit/stage/branch-switch alters .git, not the files fff
  // indexes, so reindexToken doesn't advance for those (App gates it on
  // worktreeTouched) — a checkout's on-disk file writes DO advance it, via the
  // watcher's mixed burst. (reindexToken 0 is the initial mount; the scanned
  // subscription above owns the first scan, so reindexing there would
  // needlessly restart it.)
  const searchOpenRef = useRef(searchOpen);
  searchOpenRef.current = searchOpen;
  useEffect(() => {
    if (inputs.reindexToken === 0) {
      return;
    }
    const client = activeSearchClient(root);
    if (!client) {
      return;
    }
    let cancelled = false;
    void client.reindex().then(() => {
      // Only re-derive when something is actually searching; an idle reindex
      // still freshens the index for the next open, it just needn't re-render.
      if (!cancelled && searchOpenRef.current) {
        setScanVersion((version) => version + 1);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [inputs.reindexToken, root]);

  return { scanVersion, searchHits, explorerFffServed, filesFffServed };
}
