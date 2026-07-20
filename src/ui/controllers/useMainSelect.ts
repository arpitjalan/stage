import { useLayoutEffect, useRef, useState } from "react";
import type { AppTheme } from "../../hunkdiff/opentui";
import { copyToClipboard } from "../lib/clipboard";
import {
  clampSelectableRow,
  firstSelectableRow,
  lastSelectableRow,
  mainSelectContentWidth,
  selectGeometry,
  selectRangeText,
  selectTargetOf,
  selectableRowAtOffset,
  selectableRowForLine,
  stepSelectableRow,
  strideSelectableRow,
} from "../lib/mainSelectView";
import type { MainContent } from "./mainContent";
import type { BindingHandlers, ControllerContext } from "./context";

/** The select-mode cursor over a file view's rows; null = mode off. */
export interface MainSelectState {
  cursor: number;
  anchor: number | null;
}

/**
 * Owns the main pane's select mode: a line cursor over a READ view (v in a
 * file view), range anchor, and yank. No git operations — the mode's only
 * output is the clipboard. The shell renders the cursor via MainPane's
 * `select` prop and routes keys here through the isolated `mainSelect`
 * context. Eligibility/geometry live in ui/lib/mainSelectView (shared with
 * MainPane, so the mapping's two ends cannot drift).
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
  const target = selectTargetOf(content);

  // The mode is bound to ONE view's rows: any content identity change (other
  // file opened, view mode cycled, panel switch, diffing mode) force-exits.
  // Refreshes that rebuild the same title keep the mode — matching staging,
  // which preserves its cursor across reloads; stored indexes are re-clamped
  // against the fresh geometry on every use.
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
    const measured = geometry();
    if (!measured || firstSelectableRow(measured) === -1) {
      applySelect(() => null);
    }
    // Per content object: only rebuilds can change eligibility.
  }, [content]);

  const geometry = () =>
    target
      ? selectGeometry(
          target.file,
          deps.diffTheme(),
          mainSelectContentWidth(deps.paneWidth()),
          deps.wrap(),
          target.fileViewStyle,
        )
      : null;

  const enter = (openAtLine?: number) => {
    if (!target) {
      ctx.showNotice("select works in file views (v on a file, or enter in the explorer)");
      return;
    }
    const measured = geometry();
    if (!measured || firstSelectableRow(measured) === -1) {
      ctx.showNotice("nothing to select");
      return;
    }
    // The cursor materializes where the reader's eye is: an in-view search's
    // current match (openAtLine) or the search preview's centered match line
    // when there is one, else the top VISIBLE line — never row 0.
    const targetLine = openAtLine ?? (content.kind === "diff" ? content.focusLine : undefined);
    const focusRow = targetLine !== undefined ? selectableRowForLine(measured, targetLine) : -1;
    const cursor =
      focusRow !== -1
        ? focusRow
        : selectableRowAtOffset(measured, Math.max(0, deps.scrollTop() - target.offsetRows));
    if (cursor === -1) {
      ctx.showNotice("nothing to select");
      return;
    }
    applySelect(() => ({ cursor, anchor: null }));
  };

  const exit = () => applySelect(() => null);

  const moveTo = (index: number) =>
    applySelect((current) => (current ? { ...current, cursor: index } : current));

  const move = (direction: 1 | -1, cells?: number) => {
    if (!selectRef.current) {
      return;
    }
    const measured = geometry();
    if (!measured) {
      return;
    }
    applySelect((current) => {
      if (!current) {
        return current;
      }
      // Re-clamp first: a same-title refresh may have shrunk the rows under
      // a stored cursor, and stepping from an out-of-range index no-ops.
      const from = clampSelectableRow(measured, current.cursor);
      if (from === -1) {
        return current;
      }
      return {
        ...current,
        cursor:
          cells === undefined
            ? stepSelectableRow(measured, from, direction)
            : strideSelectableRow(measured, from, direction, cells),
      };
    });
  };

  const halfPage = () => Math.max(1, Math.ceil(deps.viewportHeight() / 2));

  const yank = () => {
    // The ref, not render state: a move and y landing in one tick must yank
    // the moved-to range.
    const current = selectRef.current;
    if (!current || !target) {
      return;
    }
    const measured = geometry();
    if (!measured) {
      return;
    }
    const cursor = clampSelectableRow(measured, current.cursor);
    if (cursor === -1) {
      ctx.showNotice("nothing to yank");
      return;
    }
    const anchor = current.anchor === null ? null : clampSelectableRow(measured, current.anchor);
    const start = anchor === null ? cursor : Math.min(anchor, cursor);
    const end = anchor === null ? cursor : Math.max(anchor, cursor);
    const text = selectRangeText(
      measured,
      start,
      end,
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

  const handlers: BindingHandlers = {
    "mainSelect.back": () => exit(),
    "mainSelect.select": () =>
      applySelect((current) =>
        current ? { ...current, anchor: current.anchor === null ? current.cursor : null } : current,
      ),
    "mainSelect.yank": () => yank(),
    "mainSelect.down": () => move(1),
    "mainSelect.up": () => move(-1),
    "mainSelect.halfDown": () => move(1, halfPage()),
    "mainSelect.halfUp": () => move(-1, halfPage()),
    "mainSelect.pageDown": () => move(1, Math.max(1, deps.viewportHeight())),
    "mainSelect.pageUp": () => move(-1, Math.max(1, deps.viewportHeight())),
    "mainSelect.first": () => {
      const measured = selectRef.current ? geometry() : null;
      const row = measured ? firstSelectableRow(measured) : -1;
      if (row !== -1) {
        moveTo(row);
      }
    },
    "mainSelect.last": () => {
      const measured = selectRef.current ? geometry() : null;
      const row = measured ? lastSelectableRow(measured) : -1;
      if (row !== -1) {
        moveTo(row);
      }
    },
  };

  return { select, target, enter, exit, handlers };
}
