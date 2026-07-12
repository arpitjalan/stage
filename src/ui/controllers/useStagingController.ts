import { useRef, useState } from "react";
import { languageForPath, loadRawStagedPatch, loadRawUnstagedPatch } from "../../core/diffs";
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
import { clampIndex } from "../../lib/list";
import {
  buildPatchRows,
  patchRowHeight,
  patchTextWidth,
  stagingEditorWidth,
  type PatchRow,
} from "../lib/patchLayout";
import { tokenizePatchRows, type CodeToken } from "../lib/highlight";
import type { BindingHandlers, ControllerContext } from "./context";

/** State for the hunk/line staging editor occupying the main pane. */
export interface StagingState {
  path: string;
  side: "unstaged" | "staged";
  parsed: ParsedPatch;
  rows: PatchRow[];
  /** Per-row syntax tokens; null until the async highlight lands (plain render). */
  tokens: Array<CodeToken[] | undefined> | null;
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
    /** Shiki theme id for syntax-highlighting the editor rows. */
    themeId: () => string;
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
    const rows = buildPatchRows(parsed);
    return {
      path,
      side,
      parsed,
      rows,
      tokens: null,
      cursor: clampIndex(previous?.cursor ?? 0, rows.length),
      anchor: null,
    };
  };

  // Highlighting arrives after the rows do (shiki loads lazily). It is kicked
  // from the row-producing events — open/reload/side-toggle all land here —
  // not from an effect: rows only ever change through these events. The seq
  // aborts in-flight tokenization (between hunks) and drops stale results; the
  // rows-identity check keeps tokens paired with exactly their rows. themeId
  // is read once per fill — safe because the settings modal (the only live
  // theme switch) and the staging editor cannot be open at the same time; a
  // path that changes themes while the editor shows must re-highlight here.
  const highlightSeqRef = useRef(0);
  const openStagingState = (state: StagingState) => {
    setStaging(state);
    const seq = (highlightSeqRef.current += 1);
    const stale = () => highlightSeqRef.current !== seq;
    void tokenizePatchRows(state.rows, languageForPath(state.path), deps.themeId(), stale)
      .then((tokens) => {
        if (tokens && !stale()) {
          setStaging((current) =>
            current && current.rows === state.rows ? { ...current, tokens } : current,
          );
        }
      })
      // Highlighting is strictly cosmetic: any failure means staying plain,
      // never an unhandledRejection reaching the process crash handler.
      .catch(() => {});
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
    highlightSeqRef.current += 1; // abort any in-flight highlight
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

  /** Selected changed lines, grouped per hunk; whole hunk when cursor sits on a header. */
  const stagingSelections = (state: StagingState): HunkSelection[] => {
    const start = state.anchor === null ? state.cursor : Math.min(state.anchor, state.cursor);
    const end = state.anchor === null ? state.cursor : Math.max(state.anchor, state.cursor);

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
    const { textWidth } = patchTextWidth(state.rows, stagingEditorWidth(deps.paneWidth()));
    let travelled = 0;
    let steps = 0;
    let index = state.cursor;
    while (travelled < cells) {
      index += direction;
      const row = state.rows[index];
      if (!row) {
        break;
      }
      travelled += patchRowHeight(row, textWidth);
      steps += 1;
    }
    return Math.max(1, steps);
  };

  const moveCursor = (target: number) =>
    setStaging((current) =>
      current ? { ...current, cursor: clampIndex(target, current.rows.length) } : current,
    );

  const handlers: BindingHandlers = {
    "staging.back": () => exitStaging(),
    "staging.apply": () => void applyStagingSelection(),
    "staging.discard": () => discardStagingSelection(),
    "staging.side": () => void toggleStagingSide(),
    "staging.select": () =>
      setStaging((current) =>
        current ? { ...current, anchor: current.anchor === null ? current.cursor : null } : current,
      ),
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
  };

  return { staging, enterStaging, exitStaging, reloadIfOpen, handlers };
}
