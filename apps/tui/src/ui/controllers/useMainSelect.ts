import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { AppTheme, InlineNotesByFile } from "../../hunkdiff/opentui";
import { copyToClipboard } from "../lib/clipboard";
import {
  clampSelectableRow,
  entrySelectSide,
  firstSelectableRow,
  flipSelectSide,
  hasSelectableRow,
  lastSelectableRow,
  mainSelectContentWidth,
  selectRangeAnchor,
  selectRangeText,
  selectableRowAtOffset,
  selectableRowForLine,
  selectedLineAt,
  stepSelectableRow,
  streamFiles,
  strideSelectableRow,
  type SelectedLine,
  type SelectSide,
  type StreamFile,
} from "../lib/mainSelectView";
import { ANCHOR_MAX_LINES } from "../lib/reviewText";
import type { MainContent } from "./mainContent";
import type { BindingHandlers, ControllerContext } from "./context";
import type { ReviewDraft } from "./useReviewController";

/** The select-mode cursor over ONE file's rows; null = mode off. */
export interface MainSelectState {
  /** Planned-row index WITHIN the active file. */
  cursor: number;
  /** Same space; ranges are file-local by construction, so no clipping. */
  anchor: number | null;
  /** Index into streamFiles() — the fast path for render and movement. */
  file: number;
  /** HunkDiffFile.id of the active file. The index alone cannot survive a
   *  refresh (staging a file moves it between sections and shifts every
   *  index), so this is re-found on each use. */
  fileId: string;
  /** The active file's path — the SECOND re-anchor key, because a same-title
   *  rebuild can legitimately change the source id (a clean file view becomes
   *  a dirty one, `file:` → `fileview:`). */
  path: string;
  /** The section the active file was in, which SCOPES that path fallback: the
   *  working-tree overview renders a partially-staged path in BOTH sections,
   *  and those two copies address different line spaces. */
  sectionIndex: number;
  /** The COLUMN the cursor addresses. Always "new" under stack, where a row is
   *  one line and there is no second column to move to; `tab` flips it in
   *  split. Ranges are column-scoped, so a flip clears the anchor. */
  side: SelectSide;
  /** The line the cursor addresses AND the column that number belongs to, for
   *  re-anchoring across a layout flip — row INDEXES are layout-specific (split
   *  pairs changes; stack sequences them). The side is part of the value because
   *  a stack deletion row answers with an OLD number under a "new"-side cursor,
   *  and re-finding it as a new-side line lands on a different line entirely.
   *  Maintained on every cursor move, read nowhere else. */
  cursorLine: SelectedLine | null;
  /** Same, for the range anchor; null while no range is open. */
  anchorLine: SelectedLine | null;
}

/**
 * Where `v` should open the cursor: a new-side line number, plus the file it
 * belongs to when the caller knows it (the in-view search's current match
 * carries its own section/file coordinates). Without them the line is resolved
 * against the whole stream — the search PREVIEW's focus line, whose content is
 * a single file view.
 */
export interface SelectOpenAt {
  line: number;
  sectionIndex?: number;
  fileIndex?: number;
  /** The COLUMN `line` belongs to (an old-side search match opens in the left
   *  pane). Defaults to "new"; a file with no new-side row falls back to "old"
   *  so a pure deletion is not reported as "nothing to select". */
  side?: SelectSide;
}

/** Content whose files the cursor can walk. */
function walkable(content: MainContent) {
  return content.kind === "diff" || content.kind === "commit";
}

/**
 * Owns the main pane's select mode: a line cursor over a READ view (v in a
 * diff), range anchor, yank, and the review-comment anchor. No git operations
 * — the mode's only outputs are the clipboard and a comment draft. The shell
 * renders the cursor via MainPane's `select` prop and routes keys here through
 * the isolated `mainSelect` context. Eligibility/geometry live in
 * ui/lib/mainSelectView (shared with MainPane, so the mapping's two ends
 * cannot drift).
 *
 * The mode spans MULTI-FILE content (the working-tree overview, a commit) as
 * well as file views: comment anchors are line numbers, which every stack row
 * carries unambiguously. Copy semantics across a compact diff stayed undecided
 * (patch-style vs code), so YANK keeps its file-local behavior and its output
 * is unchanged — the cursor generalizes, the copy question does not.
 */
export function useMainSelect(
  ctx: ControllerContext,
  deps: {
    content: MainContent;
    /** Current scroll offset of the main pane (content coordinates). */
    scrollTop: () => number;
    viewportHeight: () => number;
    paneWidth: () => number;
    wrap: () => boolean;
    diffTheme: () => AppTheme;
    /** The RESOLVED layout ("auto" already collapsed), as a VALUE: the cursor's
     *  row INDEXES are layout-specific, so a flip has to be OBSERVED (see the
     *  re-anchor effect), not merely read at keypress time. */
    diffLayout: "split" | "stack";
    /** Whether the viewed diff describes the worktree, so a comment knows
     *  later whether opening the file on disk means the same lines. */
    /** Which blob THIS file's new-side numbers address — per file, because one
     *  view mixes them (a path appears in both working-tree sections). */
    origin: (fileId: string) => "worktree" | "index" | "other";
    /** Hand a finished comment anchor to the review controller. */
    onComment: (draft: ReviewDraft) => void;
    /** The inline review cards the pane is currently rendering. Cards are ROWS,
     *  so the cursor's index space and every row's top shift with them — the
     *  walk must measure the geometry the reader is actually looking at. */
    notes: () => InlineNotesByFile | undefined;
  },
) {
  const [select, setSelect] = useState<MainSelectState | null>(null);
  // Every transition computes from the REF and writes it back synchronously
  // BEFORE setState: keys coalescing into one tick (key repeat, batched
  // input) must each see the previous key's result, and React runs setState
  // updaters at flush, not at call time — the moveLogCursor/settings-cycle
  // rule. State exists only so the UI re-renders.
  const selectRef = useRef<MainSelectState | null>(null);
  const applySelect = (updater: (current: MainSelectState | null) => MainSelectState | null) => {
    const next = updater(selectRef.current);
    selectRef.current = next;
    setSelect(next);
  };

  const { content } = deps;

  // The mode is bound to ONE view's rows: any content identity change (other
  // file opened, view mode cycled, panel switch, diffing mode) force-exits.
  // Refreshes that rebuild the same title keep the mode — matching staging,
  // which preserves its cursor across reloads; stored indexes are re-clamped
  // against the fresh geometry on every use, and the active FILE is re-found
  // by id (a stage/unstage reorders the sections under an open mode).
  const contentKey = `${content.kind}:${content.title}:${
    content.kind === "diff" ? (content.fileView ?? "") : ""
  }`;
  // Layout effect: the reset must land in the same commit as the content
  // switch, or the old cursor paints one frame over the new content.
  useLayoutEffect(() => {
    applySelect(() => null);
    // applySelect is render-stable in behavior (setState + ref write).
  }, [contentKey]);
  // A same-title rebuild can still invalidate the mode wholesale (file
  // emptied/deleted → no selectable rows): exit instead of showing select
  // hints over a cursor that no longer exists.
  useLayoutEffect(() => {
    if (selectRef.current === null) {
      return;
    }
    const active = activeFile(selectRef.current);
    if (active === null) {
      applySelect(() => null);
      return;
    }
    // Re-anchoring may have followed the file to a new id/index: persist it,
    // or the NEXT lookup starts from the stale key again. Only on a real
    // change — an unconditional write would re-render on every rebuild.
    if (
      active.entry.fileId !== selectRef.current.fileId ||
      active.index !== selectRef.current.file
    ) {
      applySelect((current) =>
        current
          ? {
              ...current,
              file: active.index,
              fileId: active.entry.fileId,
              path: active.entry.path,
              sectionIndex: active.entry.sectionIndex,
            }
          : current,
      );
    }
    // Per content object: only rebuilds can change eligibility.
  }, [content]);

  /** The layout the pane RENDERS: a file view forces stack whatever the
   *  setting says (MainPane's own `effectiveLayout`), and measuring the other
   *  one would put every cursor row on a stream nobody is looking at. */
  const layout: "split" | "stack" =
    content.kind === "diff" && content.fileView !== undefined ? "stack" : deps.diffLayout;

  const streams = (): StreamFile[] =>
    walkable(content)
      ? streamFiles(
          content,
          mainSelectContentWidth(deps.paneWidth()),
          deps.wrap(),
          deps.diffTheme(),
          content.kind === "diff" ? content.fileView : undefined,
          deps.notes(),
          layout,
        )
      : [];

  /** A file the cursor may rest in: binaries, renames and mode changes render
   *  a two-row message with an EMPTY row plan and are routine in a combined
   *  diff, so the cursor steps over them. EITHER column counts (decision 7) —
   *  a whole-file deletion has no new-side row and would otherwise report
   *  "nothing to select" over a screen full of visible code. */
  const eligible = (entry: StreamFile) =>
    hasSelectableRow(entry.geometry, "new") || hasSelectableRow(entry.geometry, "old");

  const entrySide = (entry: StreamFile, preferred: SelectSide = "new"): SelectSide =>
    entrySelectSide(entry.geometry, preferred);

  /**
   * Re-find the state's file in the CURRENT stream. By id FIRST: a stage or
   * unstage moves a path between the unstaged and staged sections, and those
   * two copies address different line spaces, so the id is what keeps the
   * cursor on the one the reader is looking at. By path only when the fresh
   * stream holds exactly one file with it IN THE SAME SECTION — the builders
   * legitimately change a view's source id under a same-title rebuild (a clean
   * file view becomes a dirty one), and the mode is documented to survive that.
   * The section scope is what keeps the fallback usable at all in the working
   * tree overview: a partially-staged path is rendered TWICE there, and an
   * unscoped uniqueness test would drop the reviewer out of the mode every time
   * an unrelated file turned dirty and shifted the id's ordinal (review-caught,
   * and the arc's own use case — reviewing while an agent keeps writing).
   * Ambiguous or gone → null, and the mode exits rather than guess.
   */
  const activeFile = (
    state: MainSelectState,
    list: StreamFile[] = streams(),
  ): { index: number; entry: StreamFile } | null => {
    let index = list.findIndex((entry) => entry.fileId === state.fileId);
    if (index === -1) {
      const matches = list.filter(
        (entry) => entry.path === state.path && entry.sectionIndex === state.sectionIndex,
      );
      index = matches.length === 1 ? list.indexOf(matches[0]!) : -1;
    }
    const entry = list[index];
    return entry && eligible(entry) ? { index, entry } : null;
  };

  /**
   * A layout flip re-anchors the cursor BY LINE. Row indexes are
   * layout-specific — a 3-deletion/3-addition block is six stack rows and three
   * split ones — so the stored index addresses an unrelated line the instant a
   * resize crosses SPLIT_LAYOUT_MIN_WIDTH. Both endpoints are re-found in the
   * fresh geometry through the stable `line:<hunk>:old|new:<n>` anchors, each on
   * the COLUMN its number belongs to: a stack deletion row answers with an
   * old-side number under a "new"-side cursor, and looking that number up as a
   * new-side line silently lands on the surviving line that now carries it
   * (review-caught). The cursor's column follows the line it re-found, so a
   * deletion the reader was on lands in split's LEFT pane.
   *
   * The mode still EXITS rather than land somewhere arbitrary when a lookup
   * fails, or when a stack range spanned both columns: split ranges are
   * column-scoped (decision 1), so such a range has no representation there.
   */
  useLayoutEffect(() => {
    const state = selectRef.current;
    if (state === null) {
      return;
    }
    const active = activeFile(state);
    if (!active) {
      applySelect(() => null);
      return;
    }
    const geometry = active.entry.geometry;
    // The layout the CURSOR'S FILE renders under: a one-sided file stacks
    // inside a split pane, so its rows have one column no matter what the
    // pane is set to (StreamFile.layout).
    const fileLayout = active.entry.layout;
    const rowFor = (at: SelectedLine | null) =>
      at === null ? -1 : selectableRowForLine(geometry, at.line, at.side);
    const cursorAt = state.cursorLine;
    const cursor = rowFor(cursorAt);
    const anchorAt = state.anchorLine;
    const anchor = state.anchor === null ? null : rowFor(anchorAt);
    const splitCrossColumn =
      fileLayout === "split" &&
      state.anchor !== null &&
      anchorAt !== null &&
      cursorAt !== null &&
      anchorAt.side !== cursorAt.side;
    if (cursorAt === null || cursor === -1 || anchor === -1 || splitCrossColumn) {
      applySelect(() => null);
      ctx.showNotice("select closed — layout changed");
      return;
    }
    // Stack has ONE column — a row IS both numbers there — so the side
    // normalizes back to "new"; split addresses the pane the line lives in.
    const side: SelectSide = fileLayout === "stack" ? "new" : cursorAt.side;
    applySelect((current) =>
      current
        ? {
            ...current,
            cursor,
            anchor,
            side,
            file: active.index,
            fileId: active.entry.fileId,
            path: active.entry.path,
            sectionIndex: active.entry.sectionIndex,
          }
        : current,
    );
    // ONLY the layout: every other input reconciles through the effects above.
  }, [layout]);

  const enter = (openAt?: SelectOpenAt) => {
    if (!walkable(content)) {
      ctx.showNotice("select works in diff views (v on a file, or enter in the explorer)");
      return;
    }
    const list = streams();
    if (!list.some(eligible)) {
      ctx.showNotice("nothing to select");
      return;
    }
    // The cursor materializes where the reader's eye is: an in-view search's
    // current match (openAt) or the search preview's centered match line when
    // there is one, else the top VISIBLE line — never row 0.
    const target: SelectOpenAt | undefined =
      openAt ??
      (content.kind === "diff" && content.focusLine !== undefined
        ? // The preview's focus line is a NEW-side number by construction.
          { line: content.focusLine, side: "new" as const }
        : undefined);
    if (target !== undefined) {
      const targetSide = target.side ?? "new";
      for (const [index, entry] of list.entries()) {
        // A bare line number does not identify a file in a multi-file diff, so
        // an openAt that KNOWS its file (the search match) is honored: without
        // this, the first file that happens to have that new-side line wins and
        // the cursor opens away from the highlighted match (review-caught).
        if (
          target.sectionIndex !== undefined &&
          (entry.sectionIndex !== target.sectionIndex || entry.fileIndex !== target.fileIndex)
        ) {
          continue;
        }
        const row = eligible(entry)
          ? selectableRowForLine(entry.geometry, target.line, targetSide)
          : -1;
        if (row !== -1) {
          applySelect(() => ({
            cursor: row,
            anchor: null,
            file: index,
            fileId: entry.fileId,
            path: entry.path,
            sectionIndex: entry.sectionIndex,
            side: targetSide,
            cursorLine: selectedLineAt(entry.geometry, row, targetSide),
            anchorLine: null,
          }));
          return;
        }
      }
    }
    const top = deps.scrollTop();
    // The first eligible file whose body reaches the viewport top; past the
    // last body (scrolled to the tail) the last eligible file wins.
    let index = list.findIndex(
      (entry) => top < entry.bodyTop + entry.bodyHeight && eligible(entry),
    );
    if (index === -1) {
      index = list.findLastIndex(eligible);
    }
    const entry = list[index];
    if (!entry) {
      ctx.showNotice("nothing to select");
      return;
    }
    const side = entrySide(entry);
    const cursor = selectableRowAtOffset(entry.geometry, Math.max(0, top - entry.bodyTop), side);
    if (cursor === -1) {
      ctx.showNotice("nothing to select");
      return;
    }
    applySelect(() => ({
      cursor,
      anchor: null,
      file: index,
      fileId: entry.fileId,
      path: entry.path,
      sectionIndex: entry.sectionIndex,
      side,
      cursorLine: selectedLineAt(entry.geometry, cursor, side),
      anchorLine: null,
    }));
  };

  const exit = useCallback(() => applySelect(() => null), []);

  const halfPage = () => Math.max(1, Math.ceil(deps.viewportHeight() / 2));

  /** Land the cursor on another file's edge row, or refuse when a range is
   *  open — a comment anchors ONE `path:start-end`, so a range that crossed a
   *  file boundary could not be recorded. Losing the anchor silently would be
   *  worse than not moving. */
  const crossFile = (list: StreamFile[], from: number, direction: 1 | -1) => {
    const state = selectRef.current;
    if (!state) {
      return;
    }
    if (state.anchor !== null) {
      ctx.showNotice("ranges stay within one file");
      return;
    }
    for (let index = from + direction; index >= 0 && index < list.length; index += direction) {
      const entry = list[index]!;
      if (!eligible(entry)) {
        continue;
      }
      // The column carries over, but only where the next file HAS one — a
      // pure-deletion file has no right pane to land in.
      const side = entrySide(entry, state.side);
      const row =
        direction === 1
          ? firstSelectableRow(entry.geometry, side)
          : lastSelectableRow(entry.geometry, side);
      applySelect((current) =>
        current
          ? {
              ...current,
              cursor: row,
              file: index,
              fileId: entry.fileId,
              path: entry.path,
              sectionIndex: entry.sectionIndex,
              side,
              cursorLine: selectedLineAt(entry.geometry, row, side),
            }
          : current,
      );
      return;
    }
  };

  const move = (direction: 1 | -1, cells?: number) => {
    const state = selectRef.current;
    if (!state) {
      return;
    }
    const list = streams();
    const active = activeFile(state, list);
    if (!active) {
      applySelect(() => null);
      return;
    }
    const geometry = active.entry.geometry;
    const side = state.side;
    // Re-clamp first: a same-title refresh may have shrunk the rows under a
    // stored cursor, and stepping from an out-of-range index no-ops.
    const from = clampSelectableRow(geometry, state.cursor, side);
    if (from === -1) {
      applySelect(() => null);
      return;
    }
    const next =
      cells === undefined
        ? stepSelectableRow(geometry, from, direction, side)
        : strideSelectableRow(geometry, from, direction, cells, side);
    applySelect((current) =>
      current
        ? {
            ...current,
            cursor: next,
            file: active.index,
            fileId: active.entry.fileId,
            path: active.entry.path,
            sectionIndex: active.entry.sectionIndex,
            cursorLine: selectedLineAt(geometry, next, side),
          }
        : current,
    );
    if (
      next === from &&
      from ===
        (direction === 1 ? lastSelectableRow(geometry, side) : firstSelectableRow(geometry, side))
    ) {
      crossFile(list, active.index, direction);
    }
  };

  /** </>: the first/last selectable row of the whole stream — clamped to the
   *  active file while a range is open (see crossFile). */
  const jumpEdge = (edge: "first" | "last") => {
    const state = selectRef.current;
    if (!state) {
      return;
    }
    const list = streams();
    const active = activeFile(state, list);
    if (!active) {
      applySelect(() => null);
      return;
    }
    const index = edge === "first" ? list.findIndex(eligible) : list.findLastIndex(eligible);
    const entry = list[index];
    if (!entry) {
      return;
    }
    if (index !== active.index && state.anchor !== null) {
      const row =
        edge === "first"
          ? firstSelectableRow(active.entry.geometry, state.side)
          : lastSelectableRow(active.entry.geometry, state.side);
      applySelect((current) =>
        current
          ? {
              ...current,
              cursor: row,
              cursorLine: selectedLineAt(active.entry.geometry, row, state.side),
            }
          : current,
      );
      ctx.showNotice("ranges stay within one file");
      return;
    }
    const side = entrySide(entry, state.side);
    const row =
      edge === "first"
        ? firstSelectableRow(entry.geometry, side)
        : lastSelectableRow(entry.geometry, side);
    applySelect((current) =>
      current
        ? {
            ...current,
            cursor: row,
            file: index,
            fileId: entry.fileId,
            path: entry.path,
            sectionIndex: entry.sectionIndex,
            side,
            cursorLine: selectedLineAt(entry.geometry, row, side),
          }
        : current,
    );
  };

  /** The active file plus its clamped inclusive row range, or null. */
  const activeRange = () => {
    const state = selectRef.current;
    if (!state) {
      return null;
    }
    const active = activeFile(state);
    if (!active) {
      return null;
    }
    const cursor = clampSelectableRow(active.entry.geometry, state.cursor, state.side);
    if (cursor === -1) {
      return null;
    }
    const anchor =
      state.anchor === null
        ? null
        : clampSelectableRow(active.entry.geometry, state.anchor, state.side);
    return {
      entry: active.entry,
      side: state.side,
      start: anchor === null ? cursor : Math.min(anchor, cursor),
      end: anchor === null ? cursor : Math.max(anchor, cursor),
    };
  };

  const yank = () => {
    // The ref, not render state: a move and y landing in one tick must yank
    // the moved-to range.
    const range = activeRange();
    if (!range) {
      ctx.showNotice("nothing to yank");
      return;
    }
    const text = selectRangeText(
      range.entry.geometry,
      range.start,
      range.end,
      mainSelectContentWidth(deps.paneWidth()),
      deps.diffTheme(),
      range.side,
    );
    if (text === "") {
      ctx.showNotice("nothing to yank");
      return;
    }
    if (!copyToClipboard(text)) {
      ctx.showNotice("selection too large to copy");
      return;
    }
    const count = text.split("\n").length - 1;
    ctx.showNotice(`yanked ${count} line${count === 1 ? "" : "s"}`);
    // Yank completes the gesture: back to reading (unlike staging, whose
    // editor stays open for the next operation).
    exit();
  };

  const comment = () => {
    const range = activeRange();
    if (!range) {
      ctx.showNotice("nothing to comment on");
      return;
    }
    const anchored = selectRangeAnchor(
      range.entry.geometry,
      range.start,
      range.end,
      mainSelectContentWidth(deps.paneWidth()),
      deps.diffTheme(),
      ANCHOR_MAX_LINES,
      range.side,
    );
    if (!anchored) {
      ctx.showNotice("nothing to comment on");
      return;
    }
    deps.onComment({
      path: range.entry.path,
      fileId: range.entry.fileId,
      origin: deps.origin(range.entry.fileId),
      ...anchored,
    });
    // Unlike yank, the mode STAYS OPEN — a reviewer leaves several comments in
    // one pass, and re-entering per comment would lose the reading position.
    // The anchor is NOT dropped here: it is what paints the range band, and
    // clearing it at open collapsed the band to the cursor row while the
    // composer was still on screen, so a comment on 2-4 highlighted only 4.
    // The shell clears it once the comment is SAVED (clearAnchor).
  };

  /** Drop the range, keeping the mode and the cursor. Called when a comment is
   *  recorded — a cancelled one keeps its range so it can be retried. */
  const clearAnchor = () =>
    applySelect((current) => (current ? { ...current, anchor: null, anchorLine: null } : current));

  /**
   * tab: address the other split column. A stack row IS one line, so there is
   * nowhere to go and the key is inert there (its footer hint is suppressed for
   * exactly that reason). Ranges are column-scoped by decision 1, so an open
   * anchor is cleared — loudly, since the reader chose those lines.
   */
  const otherSide = () => {
    const state = selectRef.current;
    if (!state) {
      return;
    }
    const active = activeFile(state);
    if (!active) {
      applySelect(() => null);
      return;
    }
    // Per FILE: a one-sided file is stack-rendered inside a split pane, and a
    // stack row IS one line — there is nowhere for tab to go there either.
    if (active.entry.layout !== "split") {
      return;
    }
    const flipped = flipSelectSide(active.entry.geometry, state);
    if (!flipped) {
      ctx.showNotice(`no ${state.side === "new" ? "old" : "new"}-side lines here`);
      return;
    }
    if (flipped.clearedAnchor) {
      ctx.showNotice("range cleared — ranges stay in one column");
    }
    applySelect((current) =>
      current
        ? {
            ...current,
            cursor: flipped.cursor,
            anchor: null,
            anchorLine: null,
            side: flipped.side,
            cursorLine: flipped.cursorLine,
          }
        : current,
    );
  };

  const handlers: BindingHandlers = {
    "mainSelect.back": () => exit(),
    "mainSelect.select": () =>
      applySelect((current) => {
        if (!current) {
          return current;
        }
        const clearing = current.anchor !== null;
        return {
          ...current,
          anchor: clearing ? null : current.cursor,
          anchorLine: clearing ? null : current.cursorLine,
        };
      }),
    "mainSelect.otherSide": () => otherSide(),
    "mainSelect.yank": () => yank(),
    "mainSelect.comment": () => comment(),
    "mainSelect.down": () => move(1),
    "mainSelect.up": () => move(-1),
    "mainSelect.halfDown": () => move(1, halfPage()),
    "mainSelect.halfUp": () => move(-1, halfPage()),
    "mainSelect.pageDown": () => move(1, Math.max(1, deps.viewportHeight())),
    "mainSelect.pageUp": () => move(-1, Math.max(1, deps.viewportHeight())),
    "mainSelect.first": () => jumpEdge("first"),
    "mainSelect.last": () => jumpEdge("last"),
  };

  return { select, enter, exit, clearAnchor, handlers };
}
