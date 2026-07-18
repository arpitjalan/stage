import { useEffect, useMemo, useRef, useState } from "react";
import { activeSearchClient } from "../../search/fffClient";
import type { ListPanelId } from "../panels";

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
  },
) {
  // A completed scan re-derives whatever is searching against the full index.
  const [scanVersion, setScanVersion] = useState(0);
  const scannedRootsRef = useRef(new Set<string>());

  // ── Live grep: the Search PANEL's `/` input is the query. ─────────────
  const searchQuery = inputs.searchQuery.trim();
  const searchHits = useMemo(() => {
    if (searchQuery === "") {
      return [];
    }
    const client = activeSearchClient(root);
    if (!client) {
      return []; // no fallback: the panel's empty text says so
    }
    const outcome = client.searchGrep(searchQuery, 100);
    return outcome.ok ? outcome.hits : [];
    // scanVersion: fuller index once the shared warm-up lands.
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

  return { scanVersion, searchHits, explorerFffServed, filesFffServed };
}
