import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  oneSidedFileSide,
  resolveFileLayout,
  type AppTheme,
  type InlineNotesByFile,
} from "../../hunkdiff/opentui";
import { mainSelectContentWidth } from "../lib/mainSelectView";
import {
  buildMatches,
  firstMatchAtOrAfter,
  orderMatchesForLayout,
  searchEligible,
  searchMatchFile,
  stepMatchIndex,
  type SearchGeometryParams,
  type SearchMatch,
} from "../lib/mainSearch";
import type { MainContent } from "./mainContent";
import type { SelectOpenAt } from "./useMainSelect";
import type { BindingHandlers, ControllerContext } from "./context";

/** The current-match overlay + strip data MainPane renders (see useMainSearch). */
export interface MainSearchView {
  /** The live query whose occurrences paint on every mounted row (draft while
   *  editing, else the committed query). "" = no highlight. */
  query: string;
  /** The current match's row (strong-tier paint + scroll target); null while editing or none. */
  current: SearchMatch | null;
  strip: {
    editing: boolean;
    /** The input value / committed query shown in the strip. */
    query: string;
    matchCount: number;
    /** Committed 0-based current index; -1 while editing. */
    index: number;
    onInput: (value: string) => void;
  };
}

/**
 * Owns the main pane's in-view content search (`/`, n/N). No git operations —
 * the mode reads MainContent and drives the scroll + highlight. Matches are
 * found in the raw line text (ui/lib/mainSearch, shared with MainPane so the
 * match list and the scroll target cannot drift); the paint re-finds
 * occurrences in each rendered row (overlayMatchSpans, same smart-case rule).
 *
 * Two query slots: `committed` (the applied search n/N walk) and `draft`
 * (null = not editing). esc peels one at a time — editing cancels back to the
 * committed query (the mainSearch context's clear), a committed query clears
 * via peelBack() inside main.back (the list.clearFilter idiom).
 */
export function useMainSearch(
  ctx: ControllerContext,
  deps: {
    content: MainContent;
    /** The RESOLVED layout, as a VALUE: it is not just a geometry input but a
     *  match-ORDER input (split pairs a deletion with an addition on one row),
     *  so the match list must rebuild when a resize flips it. */
    diffLayout: "split" | "stack";
    scrollTop: () => number;
    paneWidth: () => number;
    wrap: () => boolean;
    diffTheme: () => AppTheme;
    /** The inline review cards the pane renders — they are ROWS, so a match
     *  below one scrolls that much lower. */
    notes: () => InlineNotesByFile | undefined;
  },
) {
  const { content } = deps;
  const [committed, setCommitted] = useState("");
  const [draft, setDraft] = useState<string | null>(null);
  const [index, setIndexState] = useState(-1);
  // The index is a ref mirror: batched n/N (one input chunk = one tick) must
  // each see the previous step's result, and React runs updaters at flush
  // (the moveLogCursor rule). draft/committed stay plain state — the input
  // emits its whole value, and the dismiss handler must read the PRE-keystroke
  // query (the filter.dismiss idiom, which the render closure gives for free).
  const indexRef = useRef(-1);
  const setIndex = useCallback((next: number) => {
    indexRef.current = next;
    setIndexState(next);
  }, []);

  /** The layout the pane RENDERS: a file view is stack-rendered whatever the
   *  setting says (MainPane's own `effectiveLayout`). */
  const layout = (): "split" | "stack" =>
    content.kind === "diff" && content.fileView !== undefined ? "stack" : deps.diffLayout;

  const params = useCallback(
    (): SearchGeometryParams => ({
      contentWidth: mainSelectContentWidth(deps.paneWidth()),
      theme: deps.diffTheme(),
      wrap: deps.wrap(),
      diffLayout: deps.diffLayout,
      notes: deps.notes(),
    }),
    [deps],
  );

  // Ordered for the layout the pane paints, so n/N steps top-to-bottom (see
  // orderMatchesForLayout). Deliberately NOT keyed on `params`: its identity
  // changes every render (a fresh deps object), and the only input that can
  // REORDER matches is the layout — width and wrap move every row top by the
  // same walk, never past each other.
  const committedMatches = useMemo(
    () =>
      committed === ""
        ? []
        : orderMatchesForLayout(buildMatches(content, committed), content, params()),
    [content, committed, deps.diffLayout],
  );
  const draftMatches = useMemo(() => (draft ? buildMatches(content, draft) : []), [content, draft]);
  const clampedIndex =
    committedMatches.length === 0 ? -1 : Math.min(Math.max(0, index), committedMatches.length - 1);

  // The mode binds to ONE view's identity: opening another file/view force-
  // exits the search (useMainSelect's contentKey reset). A same-title refresh
  // keeps the mode — the re-clamp effect below reconciles the index.
  const contentKey = `${content.kind}:${content.title}:${
    content.kind === "diff" ? (content.fileView ?? "") : ""
  }`;
  const reset = useCallback(() => {
    setCommitted("");
    setDraft(null);
    indexRef.current = -1;
    setIndexState(-1);
  }, []);
  useLayoutEffect(() => {
    reset();
  }, [contentKey, reset]);
  // Same-title refresh: the match list rebuilt, the current index re-clamped
  // against it (a shrink can push the stored index past the end; a query that
  // now matches nothing drops to -1).
  useLayoutEffect(() => {
    if (draft !== null) {
      return;
    }
    if (committedMatches.length === 0) {
      if (indexRef.current !== -1) {
        setIndex(-1);
      }
      return;
    }
    if (indexRef.current < 0 || indexRef.current >= committedMatches.length) {
      setIndex(Math.min(Math.max(0, indexRef.current), committedMatches.length - 1));
    }
  }, [committedMatches, draft, setIndex]);

  const onInput = useCallback((value: string) => {
    setDraft((current) => (current === null ? current : value));
  }, []);

  const beginSearch = () => {
    if (!searchEligible(content)) {
      ctx.showNotice("nothing to search");
      return;
    }
    setDraft(committed); // prefill so `/` refines the committed query
  };

  const apply = () => {
    if (draft === null) {
      return;
    }
    const trimmed = draft.trim();
    if (trimmed === "") {
      setCommitted("");
      setDraft(null);
      setIndex(-1);
      return;
    }
    const geometry = params();
    // ORDERED, exactly as committedMatches will be: the index this stores is an
    // index INTO that list, and split reorders it (a deletion and the addition
    // beside it share one row). Landing on the raw list's Nth match would select
    // a different occurrence — sometimes one above the viewport top, which then
    // scrolls the pane backwards (review-caught).
    const matches = orderMatchesForLayout(buildMatches(content, trimmed), content, geometry);
    if (matches.length === 0) {
      // Zero matches: the input stays open (the strip says "no matches");
      // the committed query is untouched, so esc still reverts to it.
      return;
    }
    setCommitted(trimmed);
    setDraft(null);
    setIndex(firstMatchAtOrAfter(content, matches, geometry, deps.scrollTop()));
  };

  const cancelEditing = () => {
    // esc while editing peels back to the committed query (null = off).
    setDraft(null);
  };

  const dismiss = () => {
    // Backspace on an already-empty draft dismisses the whole search (the
    // filter.dismiss idiom — the render closure's draft is pre-keystroke).
    if (draft === "") {
      setCommitted("");
      setDraft(null);
      setIndex(-1);
    }
  };

  const move = (direction: 1 | -1) => {
    if (draft !== null || committedMatches.length === 0) {
      return;
    }
    setIndex(stepMatchIndex(committedMatches.length, indexRef.current, direction));
  };

  /** Called from main.back: clears a committed query first (returns true), else
   *  lets the normal back fire (the list.clearFilter peeling idiom). */
  const peelBack = (): boolean => {
    if (draft === null && committed !== "") {
      setCommitted("");
      setIndex(-1);
      return true;
    }
    return false;
  };

  /**
   * Where `v` opens select mode: the line the current match sits on, WITH the
   * match's own file coordinates — a line number alone does not identify a file
   * in a multi-file diff, and select mode would otherwise open on the first file
   * that happens to carry that line (review-caught).
   *
   * STACK keeps addressing `newAnchor` on the new side, unchanged: a stack row
   * carries both numbers, and the hints style drops deletion rows entirely, so
   * the new-side neighbour is the only anchor that always has a row. SPLIT has
   * a real left column, so an old-side match opens THERE, on its own old line.
   *
   * A wholly DELETED file is the exception to the stack rule, in either pane:
   * it has no new side for the neighbour to live on (`newAnchor` is line 0 of a
   * `+0,0` hunk), so the fallback resolves no row at all and the cursor opens
   * wherever the viewport happens to sit — in a commit view, often another
   * file. Its own rows answer either side (sideCell), so the match's line opens
   * it directly. Review-caught, twice.
   */
  const currentAnchor = (): SelectOpenAt | undefined => {
    const match = draft === null && clampedIndex >= 0 ? committedMatches[clampedIndex] : undefined;
    if (!match) {
      return undefined;
    }
    // Per FILE: a one-sided file stacks inside a split pane (resolveFileLayout),
    // and its rows have no left column to open in — the stack rule applies
    // there whatever the pane setting is, EXCEPT that a file with only an old
    // side must still be addressed on it (see above).
    const matchFile = searchMatchFile(content, match);
    const fileLayout = matchFile ? resolveFileLayout(matchFile, layout()) : layout();
    const oldSideOnly = matchFile !== undefined && oneSidedFileSide(matchFile) === "old";
    const inLeftColumn = match.side === "old" && (fileLayout === "split" || oldSideOnly);
    return {
      line: inLeftColumn ? match.line : match.newAnchor,
      side: inLeftColumn ? "old" : "new",
      sectionIndex: match.sectionIndex,
      fileIndex: match.fileIndex,
    };
  };

  const handlers: BindingHandlers = {
    "main.search": () => beginSearch(),
    "main.nextMatch": () => move(1),
    "main.prevMatch": () => move(-1),
    "mainSearch.apply": () => apply(),
    "mainSearch.clear": () => cancelEditing(),
    "mainSearch.dismiss": () => dismiss(),
  };

  const editing = draft !== null;
  const active = editing || committed !== "";
  const view: MainSearchView | null = active
    ? {
        query: editing ? (draft ?? "") : committed,
        current: !editing && clampedIndex >= 0 ? (committedMatches[clampedIndex] ?? null) : null,
        strip: {
          editing,
          query: editing ? (draft ?? "") : committed,
          matchCount: editing ? draftMatches.length : committedMatches.length,
          index: editing ? -1 : clampedIndex,
          onInput,
        },
      }
    : null;

  return { editing, active, view, handlers, peelBack, currentAnchor };
}
