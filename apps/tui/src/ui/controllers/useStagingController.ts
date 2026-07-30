import { useRef, useState } from "react";
import { logAction } from "../../core/cmdlog";
import {
  FULL_DIFF_VIEW_LINES,
  loadRawStagedPatch,
  loadRawUnstagedPatch,
  patchRenderCost,
  patchToDiffFiles,
} from "../../core/diffs";
import { applyPatch } from "../../core/mutations";
import {
  buildSelectionPatch,
  parsePatch,
  transformFor,
  wholeHunkSelection,
  type HunkSelection,
  type ParsedPatch,
} from "../../core/patch";
import type { StatusEntry } from "../../core/types";
import type { AppTheme, HunkDiffFile } from "../../hunkdiff/opentui";
import { clampIndex } from "../../lib/list";
import { buildPatchRows, rangeText, type PatchRow } from "../lib/patchLayout";
import { copyToClipboard } from "../lib/clipboard";
import { stagingAlignmentError, stagingRowBounds, stagingViewWidth } from "../lib/stagingView";
import type { BindingHandlers, ControllerContext } from "./context";

/** State for the hunk/line staging editor occupying the main pane. */
export interface StagingState {
  path: string;
  side: "unstaged" | "staged";
  parsed: ParsedPatch;
  rows: PatchRow[];
  /** The same patch in hunkdiff's file model — StagingPane renders through it. */
  file: HunkDiffFile;
  cursor: number;
  anchor: number | null;
}

/**
 * Owns the staging editor: its state, its git operations, and the handlers for
 * every `staging.*` binding id (except staging.commit, wired by the shell to the
 * commit controller). The shell renders StagingPane from `staging` and routes
 * keys here via the keymap table.
 */
export function useStagingController(
  ctx: ControllerContext,
  deps: {
    /** Called when the editor opens/closes so the shell can move focus. */
    onEnter: () => void;
    onExit: () => void;
    viewportHeight: () => number;
    /** Staging pane width (wrap-aware page strides need row heights). */
    paneWidth: () => number;
    wrap: () => boolean;
    /** The resolved diff-renderer theme (row heights are theme-keyed upstream). */
    diffTheme: () => AppTheme;
  },
) {
  const [staging, setStaging] = useState<StagingState | null>(null);
  // One busy flag for enter/apply/toggle: overlapping async staging operations
  // would otherwise race reloads and apply stale patches.
  const busyRef = useRef(false);

  const loadStagingState = async (
    path: string,
    side: "unstaged" | "staged",
    previous?: StagingState,
  ): Promise<StagingState | null> => {
    const raw =
      side === "unstaged"
        ? await loadRawUnstagedPatch(ctx.repo.root, path)
        : await loadRawStagedPatch(ctx.repo.root, path);
    const parsed = raw.trim() ? parsePatch(raw) : null;
    if (!parsed || parsed.hunks.length === 0 || !parsed.isEditable) {
      return null;
    }
    // Oversized diffs kill the renderer (native TextBuffer allocation), and
    // the editor cannot use a truncated view — its rows must align with the
    // full parsed patch. Refuse with guidance; whole-file staging still works.
    // patchRenderCost is wrap-aware: a few thousand very long lines mount as
    // many more rows than their line count.
    // The circuit-breaker ceiling, NOT the lower display budget: the editor has
    // no full-diff escape hatch, so it opens everything up to the true memory
    // limit (a truncated view would misalign its rows against the full patch).
    const renderCost = patchRenderCost(raw);
    if (renderCost > FULL_DIFF_VIEW_LINES) {
      throw new Error(
        `file too large for the staging editor (~${renderCost} rows) — space stages it whole`,
      );
    }
    // The renderer consumes hunkdiff's file model built from the SAME patch
    // text (patchToDiffFiles also sets `language`, required for highlighting).
    // Anything but exactly one file means the patch is not line-editable here.
    // maxLines null: display truncation must NEVER apply here (see guard above).
    const files = patchToDiffFiles(raw, `staging:${side}:${path}`, null);
    const file = files.length === 1 ? files[0] : undefined;
    if (!file) {
      return null;
    }
    const rows = buildPatchRows(parsed);
    // Load-time proof of the full alignment invariant (kind + line numbers per
    // row, not just counts): a misaligned file must never OPEN — refusing here
    // gives a clean notice instead of mounting into the error boundary, and it
    // makes every later positional read provably safe.
    const misalignment = stagingAlignmentError(rows, file, deps.diffTheme());
    if (misalignment) {
      throw new Error(`staging rows misaligned with renderer — ${misalignment}`);
    }
    return {
      path,
      side,
      parsed,
      rows,
      file,
      cursor: clampIndex(previous?.cursor ?? 0, rows.length),
      anchor: null,
    };
  };

  const openStagingState = (state: StagingState) => {
    setStaging(state);
  };

  const enterStaging = async (entry: StatusEntry) => {
    if (busyRef.current) {
      return;
    }
    if (entry.isUntracked) {
      ctx.showNotice("untracked file — press space to stage it whole");
      return;
    }
    if (entry.isUnmerged) {
      ctx.showNotice("conflicted file — resolve the markers, then space stages it whole");
      return;
    }
    busyRef.current = true;
    try {
      const side = entry.worktree !== "." ? "unstaged" : "staged";
      const state = await loadStagingState(entry.path, side);
      if (!state) {
        ctx.showNotice("no editable hunks (binary/rename patches stage whole-file only)");
        return;
      }
      openStagingState(state);
      deps.onEnter();
    } catch (error) {
      ctx.reportError(error);
    } finally {
      busyRef.current = false;
    }
  };

  const exitStaging = () => {
    setStaging(null);
    deps.onExit();
  };

  const reloadStaging = async (state: StagingState) => {
    try {
      const next = await loadStagingState(state.path, state.side, state);
      if (next) {
        openStagingState(next);
      } else {
        exitStaging();
      }
    } catch (error) {
      ctx.reportError(error);
      exitStaging();
    }
  };

  /** Reload the editor if it is open (e.g. after a commit consumed its content). */
  const reloadIfOpen = async () => {
    if (staging) {
      await reloadStaging(staging);
    }
  };

  /** The inclusive row range the cursor/anchor selects — ONE definition shared
   *  by staging operations and yank so their position semantics cannot drift. */
  const selectionBounds = (state: StagingState) => ({
    start: state.anchor === null ? state.cursor : Math.min(state.anchor, state.cursor),
    end: state.anchor === null ? state.cursor : Math.max(state.anchor, state.cursor),
  });

  /** Selected changed lines, grouped per hunk; whole hunk when cursor sits on a header. */
  const stagingSelections = (state: StagingState): HunkSelection[] => {
    const { start, end } = selectionBounds(state);

    if (start === end) {
      const row = state.rows[start];
      if (row?.type === "hunk") {
        return [wholeHunkSelection(state.parsed, row.hunkIndex)];
      }
    }

    const byHunk = new Map<number, Set<number>>();
    for (let index = start; index <= end; index += 1) {
      const row = state.rows[index];
      if (row?.type === "line" && row.kind !== "context") {
        let lineSet = byHunk.get(row.hunkIndex);
        if (!lineSet) {
          lineSet = new Set();
          byHunk.set(row.hunkIndex, lineSet);
        }
        lineSet.add(row.lineIndex);
      } else if (row?.type === "hunk" && start !== end) {
        // A range crossing a hunk header implies the whole hunk beneath it.
        const whole = wholeHunkSelection(state.parsed, row.hunkIndex);
        byHunk.set(row.hunkIndex, whole.lineIndexes);
      }
    }
    return [...byHunk.entries()].map(([hunkIndex, lineIndexes]) => ({ hunkIndex, lineIndexes }));
  };

  const unsplittableNotice = (selections: HunkSelection[], verb: string) =>
    ctx.showNotice(
      selections.some((selection) => selection.lineIndexes.size > 0)
        ? `selection splits the final-newline change — ${verb} the whole hunk`
        : "no changed lines selected",
    );

  const applyStagingSelection = async () => {
    if (!staging || busyRef.current) {
      return;
    }
    busyRef.current = true;
    try {
      const selections = stagingSelections(staging);
      const operation = staging.side === "unstaged" ? "stage" : "unstage";
      const patch = buildSelectionPatch(staging.parsed, selections, transformFor(operation));
      if (!patch) {
        unsplittableNotice(selections, "stage");
        return;
      }
      // The editor writes straight to the engine (no runAction), so it logs its
      // own action label — the command log groups under it, and the stall
      // watchdog names THIS write instead of whatever ran before it.
      logAction(operation === "stage" ? "staging" : "unstaging");
      await applyPatch(ctx.repo.root, patch, { cached: true, reverse: operation === "unstage" });
      ctx.bumpRefresh();
      await reloadStaging(staging);
    } catch (error) {
      ctx.reportError(error);
    } finally {
      busyRef.current = false;
    }
  };

  const discardStagingSelection = () => {
    if (!staging) {
      return;
    }
    if (staging.side !== "unstaged") {
      ctx.showNotice("switch to the unstaged side to discard (tab)");
      return;
    }
    const selections = stagingSelections(staging);
    const patch = buildSelectionPatch(staging.parsed, selections, transformFor("discard"));
    if (!patch) {
      unsplittableNotice(selections, "discard");
      return;
    }
    const state = staging;
    ctx.confirm(
      "Discard selected changes?",
      `Permanently revert the selected lines in ${state.path}.`,
      async () => {
        try {
          logAction("discarding");
          await applyPatch(ctx.repo.root, patch, { reverse: true });
          ctx.bumpRefresh();
          await reloadStaging(state);
        } catch (error) {
          ctx.reportError(error);
        }
      },
    );
  };

  const toggleStagingSide = async () => {
    if (!staging || busyRef.current) {
      return;
    }
    busyRef.current = true;
    const otherSide = staging.side === "unstaged" ? "staged" : "unstaged";
    try {
      const next = await loadStagingState(staging.path, otherSide);
      if (next) {
        openStagingState(next);
      } else {
        ctx.showNotice(`nothing on the ${otherSide} side`);
      }
    } catch (error) {
      ctx.reportError(error);
    } finally {
      busyRef.current = false;
    }
  };

  const halfPage = () => Math.ceil(deps.viewportHeight() / 2);

  /**
   * Rows to stride so the cursor travels ~`cells` of VISUAL height. Without
   * wrap every row is one cell, so this is the cell count itself; with wrap
   * it walks row heights so a "page" stays one screenful, not one screenful
   * of logical rows.
   */
  const strideForCells = (state: StagingState, direction: 1 | -1, cells: number) => {
    if (!deps.wrap()) {
      return cells;
    }
    // Row heights come from the renderer's measured geometry (cache-keyed
    // upstream, so per-keypress calls are cheap). Misalignment can't reach
    // here — loadStagingState refuses misaligned files — so the catch exists
    // only for unforeseen geometry failures; it degrades the stride silently
    // (reporting per NAV KEYPRESS would spam notices over the real error).
    let bounds: ReturnType<typeof stagingRowBounds>;
    try {
      bounds = stagingRowBounds(
        state.file,
        deps.diffTheme(),
        stagingViewWidth(deps.paneWidth()),
        deps.wrap(),
        state.rows.length,
      );
    } catch {
      return cells;
    }
    let travelled = 0;
    let steps = 0;
    let index = state.cursor;
    while (travelled < cells) {
      index += direction;
      const row = bounds[index];
      if (!row) {
        break;
      }
      travelled += row.height;
      steps += 1;
    }
    return Math.max(1, steps);
  };

  const moveCursor = (target: number) =>
    setStaging((current) =>
      current ? { ...current, cursor: clampIndex(target, current.rows.length) } : current,
    );

  const yankStagingSelection = () => {
    if (!staging) {
      return;
    }
    const { start, end } = selectionBounds(staging);
    const single = staging.rows[start];
    let text: string;
    if (start === end && single?.type === "hunk") {
      // A lone cursor on a hunk header yanks that hunk's lines (the position
      // semantics stagingSelections gives space/discard). Hunk rows are
      // contiguous: everything up to the next header belongs to it.
      let hunkEnd = start;
      while (staging.rows[hunkEnd + 1]?.type === "line") {
        hunkEnd += 1;
      }
      text = rangeText(staging.rows, start + 1, hunkEnd);
    } else {
      // Ranges yank the LITERAL rows shown — deliberately narrower than
      // space/discard, which widen a header-crossing range to whole hunks:
      // copying should never grab lines the selection doesn't visibly cover.
      text = rangeText(staging.rows, start, end);
    }
    // rangeText returns "" only when the range holds no line rows; a lone
    // blank line legitimately yields "\n" and stays yankable.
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
  };

  const handlers: BindingHandlers = {
    "staging.back": () => exitStaging(),
    "staging.yank": () => yankStagingSelection(),
    "staging.apply": () => void applyStagingSelection(),
    "staging.discard": () => discardStagingSelection(),
    "staging.side": () => void toggleStagingSide(),
    "staging.select": () =>
      setStaging((current) =>
        current ? { ...current, anchor: current.anchor === null ? current.cursor : null } : current,
      ),
    // Select the whole hunk under the cursor (lazygit's a); a second press over
    // the same span clears it. Read from `current` so batched keys anchor at
    // the freshest cursor, the staging.select idiom.
    "staging.selectHunk": () =>
      setStaging((current) => {
        if (!current) {
          return current;
        }
        const { rows, cursor } = current;
        // Walk back to this hunk's header (the cursor row itself if it is one).
        // Rows always start with a header, so header < 0 is unreachable — guard.
        let header = cursor;
        while (header >= 0 && rows[header]?.type !== "hunk") {
          header -= 1;
        }
        if (header < 0) {
          return current;
        }
        // Walk forward to the last row before the next header (or the end).
        let last = header;
        while (rows[last + 1] && rows[last + 1]!.type !== "hunk") {
          last += 1;
        }
        const spansHunk =
          (current.anchor === header && current.cursor === last) ||
          (current.anchor === last && current.cursor === header);
        return spansHunk
          ? { ...current, anchor: null }
          : { ...current, anchor: header, cursor: last };
      }),
    "staging.nextHunk": () => {
      if (!staging) {
        return;
      }
      const next = staging.rows.findIndex(
        (row, index) => index > staging.cursor && row.type === "hunk",
      );
      moveCursor(next === -1 ? staging.rows.length - 1 : next);
    },
    "staging.prevHunk": () => {
      if (!staging) {
        return;
      }
      const previous = staging.rows.findLastIndex(
        (row, index) => index < staging.cursor && row.type === "hunk",
      );
      moveCursor(previous === -1 ? 0 : previous);
    },
    "staging.down": () => staging && moveCursor(staging.cursor + 1),
    "staging.up": () => staging && moveCursor(staging.cursor - 1),
    "staging.halfDown": () =>
      staging && moveCursor(staging.cursor + strideForCells(staging, 1, halfPage())),
    "staging.halfUp": () =>
      staging && moveCursor(staging.cursor - strideForCells(staging, -1, halfPage())),
    "staging.pageDown": () =>
      staging && moveCursor(staging.cursor + strideForCells(staging, 1, deps.viewportHeight())),
    "staging.pageUp": () =>
      staging && moveCursor(staging.cursor - strideForCells(staging, -1, deps.viewportHeight())),
    "staging.first": () => moveCursor(0),
    "staging.last": () => staging && moveCursor(staging.rows.length - 1),
    // w/W are code-nav on the main read view; staging has no identifier cursor.
    // Notice into the footer so a press is not a silent no-op.
    "staging.codeNavUnavailable": () =>
      // `0`, not list.open's primary display: esc lands on the files panel,
      // where enter is files.editHunks (it would re-enter staging). l/→ cycle
      // panels since the lazygit parity pass.
      ctx.showNotice("code nav not available in staging — esc, then 0 to focus the diff"),
  };

  return { staging, enterStaging, exitStaging, reloadIfOpen, handlers };
}
