import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listIgnoredDirChildren, listTreeFiles, revExists } from "../../core/blob";
import { loadRevStats } from "../../core/diffs";
import type { FileStats, StatusEntry } from "../../core/types";
import { activeSearchClient } from "../../search/fffClient";
import { fffFilterEntries } from "../lib/fffFilter";
import { allDirPaths, buildFileTreeRows, flatFileRows } from "../lib/fileTree";

/** The explorer's pinned revision (the lens). base undefined = a commit lens
 *  (decorate what the commit touched); base "HEAD" = a branch lens (decorate
 *  divergence from the checkout). */
export interface ExplorerRev {
  rev: string;
  label: string;
  base?: string;
}

/**
 * The explorer's listing domain: whole-repo tree rows (default-collapsed),
 * the lazily-read ignored layer, and the revision-lens listing. The lens
 * STATE stays in the shell (opening it moves focus and the search
 * controller's fff-served flag reads it); everything derived from it lives
 * here.
 */
export function useExplorerController(deps: {
  root: string;
  refreshToken: number;
  /** The pinned lens, or null for the worktree view (shell state). */
  explorerRev: ExplorerRev | null;
  /** Drop a lens whose branch vanished (setExplorerRev(null) + notice). */
  onLensGone: (label: string) => void;
  /** The ignored layer's visibility (settings.explorerIgnored). */
  showIgnored: boolean;
  /** Top-level ignored entries from git (shell state — the watcher's ignored
   *  channel refreshes it). */
  ignoredListing: { dirs: string[]; files: string[] };
  /** The status entries + full repo listing the worktree view merges. */
  files: readonly StatusEntry[];
  repoPaths: readonly string[];
  /** Worktree decorations (status numstat); the lens supplies its own. */
  statusStats: ReadonlyMap<string, FileStats> | undefined;
  /** The explorer panel's `/` query. */
  filterQuery: string;
  /** Re-derive fff-served rows once the engine's warm-up scan lands. */
  scanVersion: number;
}) {
  const {
    root,
    refreshToken,
    explorerRev,
    showIgnored: ignoredEnabled,
    ignoredListing,
    files,
    repoPaths,
    statusStats,
    filterQuery,
    scanVersion,
  } = deps;

  // Explorer: the WHOLE repo as default-collapsed tree rows — expandedDirs
  // (not collapsedDirs) because a repo must open at its top level, both for
  // orientation and because expanding everything would mount every row.
  // Changed files keep their real status entries; clean files get synthetic
  // "." entries so both share the FileRow shape and renderer.
  const [expanded, setExpandedState] = useState<ReadonlySet<string>>(() => new Set());
  // State+ref lockstep (the shell's selectionRef idiom, App.tsx). Batched fold
  // keys — "hh" from key repeat arrives as ONE input chunk, so one React tick —
  // must read the state the previous handler wrote. A ROW cannot serve: its
  // `collapsed` flag was baked in by buildFileTreeRows at the last render, so
  // the second h would see the dir it just folded as still open. Every write
  // goes through setExpanded.
  const expandedRef = useRef(expanded);
  const setExpanded = useCallback((next: ReadonlySet<string>) => {
    expandedRef.current = next;
    setExpandedState(next);
  }, []);
  /** Is this dir open AS OF NOW? Mirrors buildFileTreeRows' rule exactly —
   *  any chain prefix counts (see `collapsed` there). */
  const isDirExpanded = useCallback(
    (chain: readonly string[]) => chain.some((prefix) => expandedRef.current.has(prefix)),
    [],
  );
  /** Directional, unlike toggleDir: a batched pair of fold keys must not
   *  toggle a dir back open behind the user. */
  const setDirExpanded = useCallback(
    (chain: readonly string[], expand: boolean) => {
      const next = new Set(expandedRef.current);
      // SYMMETRIC over the whole chain, both ways: a compression boundary
      // can split at a SHALLOWER level on any refresh (a sibling file
      // appears), and if only the deepest path were recorded the newly
      // independent parent would fold the subtree the user just opened.
      for (const prefix of chain) {
        if (expand) {
          next.add(prefix);
        } else {
          next.delete(prefix);
        }
      }
      setExpanded(next);
    },
    [setExpanded],
  );
  const toggleDir = useCallback(
    (dir: { path: string; chain: string[] }) => {
      // Off the LIVE state, not the row's `collapsed`, so enter and the mouse
      // are batch-safe on the same terms as h/l.
      setDirExpanded(dir.chain, !isDirExpanded(dir.chain));
    },
    [isDirExpanded, setDirExpanded],
  );

  // The lazily-read children of EXPANDED ignored dirs (one level each).
  const [ignoredChildren, setIgnoredChildren] = useState<
    ReadonlyMap<string, { dirs: string[]; files: string[] }>
  >(new Map());
  // Lazily read one LEVEL of contents for every EXPANDED ignored dir that
  // lacks them (expansion is the trigger; nested dirs repeat the cycle one
  // level down). Re-runs per refresh so expanded contents stay current; the
  // map is replaced wholesale, so collapsed-again dirs drop their cache and
  // re-read on the next expand.
  useEffect(() => {
    // Hidden layer = no reads for rows that cannot render (review-caught).
    if (!ignoredEnabled) {
      return;
    }
    let cancelled = false;
    void (async () => {
      const next = new Map<string, { dirs: string[]; files: string[] }>();
      // Level-parallel parent-first walk seeded from the TOP listing: nested
      // expanded dirs are only discoverable once their parent's children are
      // read, so the walk finds them itself — no dependence on the previous
      // map, and each level's readdirs run concurrently (review-caught: the
      // sequential loop serialized N syscalls per refresh).
      let level = ignoredListing.dirs.filter((dir) => expanded.has(dir));
      while (level.length > 0 && !cancelled) {
        const results = await Promise.all(
          level.map(async (dir) => [dir, await listIgnoredDirChildren(root, dir)] as const),
        );
        const deeper: string[] = [];
        for (const [dir, children] of results) {
          next.set(dir, children);
          for (const sub of children.dirs) {
            if (expanded.has(sub) && !next.has(sub)) {
              deeper.push(sub);
            }
          }
        }
        level = deeper;
      }
      if (!cancelled) {
        setIgnoredChildren(next);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [expanded, ignoredListing, root, refreshToken, ignoredEnabled]);

  const [revListing, setRevListing] = useState<{
    /** The rev these results belong to: consumers treat a mismatch as
     *  still-loading, so switching lenses can never show the OLD tree under
     *  the NEW title. */
    rev: string;
    paths: string[];
    stats: Map<string, FileStats>;
  } | null>(null);
  useEffect(() => {
    if (!explorerRev) {
      setRevListing(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      const [paths, stats] = await Promise.all([
        listTreeFiles(root, explorerRev.rev),
        loadRevStats(root, explorerRev.rev, explorerRev.base),
      ]);
      if (cancelled) {
        return;
      }
      // A branch lens keys on a MUTABLE name: if the branch was deleted or
      // renamed, drop the lens with a notice instead of impersonating an
      // empty repo under a stale title. (Commit lenses key on shas, which
      // stay resolvable via the reflog for the session.)
      if (paths.length === 0 && !(await revExists(root, explorerRev.rev))) {
        if (!cancelled) {
          deps.onLensGone(explorerRev.label);
        }
        return;
      }
      if (!cancelled) {
        setRevListing({ rev: explorerRev.rev, paths, stats });
      }
    })().catch(() => {
      // The chain spawns git AFTER earlier awaits resolve, so a load that
      // straddles unmount can spawn into a directory that no longer exists
      // (fixture teardown in tests; a vanished repo live). That rejection has
      // no owner — unhandled, it kills an UNRELATED test in bun's shared
      // process. Swallow: cancelled runs are teardown noise, and a live
      // failure degrades to the previous listing like any aborted load.
    });
    return () => {
      cancelled = true;
    };
    // refreshToken: a branch lens can move (commits land on it); commit
    // lenses are immutable but the reload is cheap and keeps one code path.
  }, [explorerRev, root, refreshToken]);
  // What the panel may USE this render: results for the pinned rev only.
  const activeRevListing = explorerRev && revListing?.rev === explorerRev.rev ? revListing : null;

  // The stats the explorer decorates with: worktree numstat normally, the
  // lens's own stats (commit touches / branch divergence) when pinned.
  const stats = explorerRev ? (activeRevListing?.stats ?? undefined) : statusStats;

  // The corpus (entries + grafted dirs) is its own memo so expand-all folds
  // exactly what the rows are built from — a second derivation would drift.
  const corpus = useMemo(() => {
    let entries: StatusEntry[];
    if (explorerRev) {
      // At a rev everything is a plain tree entry; decorations come from
      // the lens stats, not status codes.
      entries = (activeRevListing?.paths ?? []).map((path) => ({
        path,
        index: ".",
        worktree: ".",
        isUntracked: false,
        isUnmerged: false,
      }));
    } else {
      const changed = new Map(files.map((entry) => [entry.path, entry]));
      const listed = new Set(repoPaths);
      entries = repoPaths.map(
        (path) =>
          changed.get(path) ?? {
            path,
            index: ".",
            worktree: ".",
            isUntracked: false,
            isUnmerged: false,
          },
      );
      // Both listings load in one refresh, but a change can land between the
      // two spawns — a changed entry missing from ls-files must still show.
      for (const entry of files) {
        if (!listed.has(entry.path)) {
          entries.push(entry);
        }
      }
    }
    // The ignored layer (VS Code-greyed, never in a lens — trees have no
    // ignored files): top files + every loaded child file as entries, sorted
    // in with the git set so siblings interleave alphabetically.
    const showIgnored = ignoredEnabled && !explorerRev;
    const extraDirs = new Set<string>();
    if (showIgnored) {
      const ignoredFile = (path: string): StatusEntry => ({
        path,
        index: ".",
        worktree: ".",
        isUntracked: false,
        isUnmerged: false,
        isIgnored: true,
      });
      for (const path of ignoredListing.files) {
        entries.push(ignoredFile(path));
      }
      for (const dir of ignoredListing.dirs) {
        extraDirs.add(dir);
      }
      for (const [, children] of ignoredChildren) {
        for (const path of children.files) {
          entries.push(ignoredFile(path));
        }
        for (const dir of children.dirs) {
          extraDirs.add(dir);
        }
      }
    }
    // Deliberate ordering change (UNCONDITIONAL, so toggling the ignored
    // layer never reshuffles tracked rows — review-caught): files collate by
    // localeCompare, matching the DIR sort fileTree always used, instead of
    // ls-files' bytewise order ("bun.lock" before "CLAUDE.md", like VS Code).
    entries.sort((a, b) => a.path.localeCompare(b.path));
    return { entries, extraDirs };
  }, [
    explorerRev,
    activeRevListing,
    repoPaths,
    files,
    ignoredEnabled,
    ignoredListing,
    ignoredChildren,
  ]);

  const rows = useMemo(() => {
    const { entries, extraDirs } = corpus;
    if (filterQuery.trim() !== "") {
      // fff serves the explorer's filter (the UX-redesign uniform rule):
      // whole-repo typo-tolerant hits — collapsed subtrees included — mapped
      // onto the listing's entries so status decorations survive. Never in a
      // lens (fff searches the WORKTREE; the lens shows a commit's tree).
      const client = explorerRev ? null : activeSearchClient(root);
      if (client) {
        // synthesizeMissing: in fff's index but not yet in ours (listing
        // refresh lag) shows plain rather than hiding — see fffFilterEntries.
        const needle = filterQuery.trim();
        return flatFileRows(fffFilterEntries(client, needle, entries, { synthesizeMissing: true }));
        // scanVersion (deps): same query, fuller index post warm-up.
      }
      // Degrade (no engine) and lens mode: flatten LOADED rows only, the
      // generic substring narrowing applies downstream (files-panel
      // precedent) — matching inside collapsed ignored dirs would mean
      // enumerating them; the laziness contract wins.
      return flatFileRows(entries);
    }
    return buildFileTreeRows(entries, {
      expandedDirs: expanded,
      statsOf: (entry) => stats?.get(entry.path),
      extraDirs,
    });
  }, [corpus, explorerRev, filterQuery, expanded, stats, root, scanVersion]);

  /**
   * lazygit's `-`/`=`. Both no-op under a committed `/` query, the files
   * panel's rule: the rows are FLAT there, so the keys would paint nothing
   * while silently rewriting the fold state the user returns to.
   *
   * Expand-all deliberately skips `extraDirs` — the gitignored graft. Those
   * dirs read one level of children per expand (the effect above), so
   * unfolding them all would turn every later refresh into a readdir sweep of
   * node_modules: measured ~966 readdirs after three presses on this repo.
   * Ignored dirs still expand one at a time, by hand.
   */
  const filtered = () => filterQuery.trim() !== "";
  const expandAll = useCallback(() => {
    if (!filtered()) {
      setExpanded(allDirPaths(corpus.entries));
    }
  }, [corpus, filterQuery, setExpanded]);
  const collapseAll = useCallback(() => {
    if (!filtered()) {
      setExpanded(new Set());
    }
  }, [filterQuery, setExpanded]);

  return {
    toggleDir,
    isDirExpanded,
    setDirExpanded,
    expandAll,
    collapseAll,
    ignoredChildren,
    activeRevListing,
    stats,
    rows,
  };
}
