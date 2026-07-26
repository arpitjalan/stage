import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { AppTheme, InlineNotesByFile } from "../../hunkdiff/opentui";
import { copyToClipboard } from "../lib/clipboard";
import {
  clampSelectableRow,
  firstSelectableRow,
  lastSelectableRow,
  mainSelectContentWidth,
  selectRangeAnchor,
  selectRangeText,
  selectLayoutEligible,
  selectableRowAtOffset,
  selectableRowForLine,
  stepSelectableRow,
  streamFiles,
  strideSelectableRow,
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
}

/** Content whose files the cursor can walk (the walk is stack-only). */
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
    /** The RESOLVED layout ("auto" already collapsed) — the row map is
     *  stack-only, so a split-effective diff refuses the mode. */
    diffLayout: () => "split" | "stack";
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

  const streams = (): StreamFile[] =>
    walkable(content)
      ? streamFiles(
          content,
          mainSelectContentWidth(deps.paneWidth()),
          deps.wrap(),
          deps.diffTheme(),
          content.kind === "diff" ? content.fileView : undefined,
          deps.notes(),
        )
      : [];

  /** A file the cursor may rest in: binaries, renames and mode changes render
   *  a two-row message with an EMPTY row plan and are routine in a combined
   *  diff, so the cursor steps over them. */
  const eligible = (entry: StreamFile) => firstSelectableRow(entry.geometry) !== -1;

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

  const enter = (openAt?: SelectOpenAt) => {
    if (!walkable(content)) {
      ctx.showNotice("select works in diff views (v on a file, or enter in the explorer)");
      return;
    }
    // Compact and multi-file diffs honor the diffLayout setting; the row map
    // is stack-only, so a split render would map the cursor onto the wrong
    // column. File views always force stack. Mirrors code-nav's refusal. The
    // App re-checks this on every render and exits the mode when a layout flip
    // makes it false — this is the open-time half of one rule.
    if (!selectLayoutEligible(content, deps.diffLayout())) {
      ctx.showNotice("select needs stack layout — press v for a file view");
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
        ? { line: content.focusLine }
        : undefined);
    if (target !== undefined) {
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
        const row = eligible(entry) ? selectableRowForLine(entry.geometry, target.line) : -1;
        if (row !== -1) {
          applySelect(() => ({
            cursor: row,
            anchor: null,
            file: index,
            fileId: entry.fileId,
            path: entry.path,
            sectionIndex: entry.sectionIndex,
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
    const cursor = selectableRowAtOffset(entry.geometry, Math.max(0, top - entry.bodyTop));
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
    }));
  };

  // Stable: the App's eligibility effect depends on it (a per-render identity
  // would re-run the effect every frame). Only refs and setState inside.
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
      const row =
        direction === 1 ? firstSelectableRow(entry.geometry) : lastSelectableRow(entry.geometry);
      applySelect((current) =>
        current
          ? {
              ...current,
              cursor: row,
              file: index,
              fileId: entry.fileId,
              path: entry.path,
              sectionIndex: entry.sectionIndex,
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
    // Re-clamp first: a same-title refresh may have shrunk the rows under a
    // stored cursor, and stepping from an out-of-range index no-ops.
    const from = clampSelectableRow(geometry, state.cursor);
    if (from === -1) {
      applySelect(() => null);
      return;
    }
    const next =
      cells === undefined
        ? stepSelectableRow(geometry, from, direction)
        : strideSelectableRow(geometry, from, direction, cells);
    applySelect((current) =>
      current
        ? {
            ...current,
            cursor: next,
            file: active.index,
            fileId: active.entry.fileId,
            path: active.entry.path,
            sectionIndex: active.entry.sectionIndex,
          }
        : current,
    );
    if (
      next === from &&
      from === (direction === 1 ? lastSelectableRow(geometry) : firstSelectableRow(geometry))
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
          ? firstSelectableRow(active.entry.geometry)
          : lastSelectableRow(active.entry.geometry);
      applySelect((current) => (current ? { ...current, cursor: row } : current));
      ctx.showNotice("ranges stay within one file");
      return;
    }
    const row =
      edge === "first" ? firstSelectableRow(entry.geometry) : lastSelectableRow(entry.geometry);
    applySelect((current) =>
      current
        ? {
            ...current,
            cursor: row,
            file: index,
            fileId: entry.fileId,
            path: entry.path,
            sectionIndex: entry.sectionIndex,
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
    const cursor = clampSelectableRow(active.entry.geometry, state.cursor);
    if (cursor === -1) {
      return null;
    }
    const anchor =
      state.anchor === null ? null : clampSelectableRow(active.entry.geometry, state.anchor);
    return {
      entry: active.entry,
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
    // Unlike yank, the mode STAYS OPEN with the anchor cleared: a reviewer
    // leaves several comments in one pass, and re-entering the mode per
    // comment would lose the reading position.
    applySelect((current) => (current ? { ...current, anchor: null } : current));
  };

  const handlers: BindingHandlers = {
    "mainSelect.back": () => exit(),
    "mainSelect.select": () =>
      applySelect((current) =>
        current ? { ...current, anchor: current.anchor === null ? current.cursor : null } : current,
      ),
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

  return { select, enter, exit, handlers };
}
