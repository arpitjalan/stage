import { useEffect, useRef } from "react";
import { copyToClipboard } from "../lib/clipboard";
import { patchSelectionContainerClimb } from "../lib/selectionClimb";

/** The Selection members this consumes (structural: the renderer's
 *  Selection class isn't re-exported through @opentui/core's barrel).
 *  anchor/focus are absolute screen cells — what the clean re-render maps
 *  back into content rows/columns. */
export interface FinishedSelection {
  getSelectedText(): string;
  anchor: { x: number; y: number };
  focus: { x: number; y: number };
  /** The renderables the walk selected — the ownership signal (confinement
   *  keeps them all inside the pane the drag started in). */
  selectedRenderables: unknown[];
}

/** The renderer surface used: its EventEmitter pair for the SELECTION event
 *  (emitted exactly once per drag — by finishSelection() on mouse-up), plus
 *  the selection accessors the stale-highlight clear needs. */
interface SelectionEmitter {
  on(event: "selection", handler: (selection: FinishedSelection) => void): unknown;
  off(event: "selection", handler: (selection: FinishedSelection) => void): unknown;
  getSelection(): { isDragging: boolean } | null;
  clearSelection(): void;
}

/**
 * Mouse drag-select → clipboard: the renderer's native selection already
 * tracks the drag and paints the highlight; releasing the button emits one
 * "selection" event, and this hook is its only listener — copy via OSC 52,
 * report honestly, leave the highlight (the next click/drag clears it
 * natively). Plain clicks arrive as zero-width selections and stay silent.
 *
 * The copied text is the PAINTED selection: character-exact for partial
 * lines; interior rows of a multi-row drag include the gutter as shown
 * (terminal-selection fidelity — the code-only re-render for main-pane
 * drags is a recorded follow-up, TODO.md).
 */
export function useSelectionCopy(
  renderer: SelectionEmitter,
  showNotice: (text: string) => void,
  /** Data-refresh signal: a kept highlight repaints over REFRESHED content
   *  (reused renderables keep their selection bands — PTY-verified), so it
   *  is cleared when this changes. View switches self-clean (renderables
   *  are destroyed); refreshes are the case that misleads. */
  refreshEpoch: unknown,
  /** Optional clean re-render: maps the selection into content and returns
   *  gutter-free text; null = "not mine" (fall back to the painted cells);
   *  "" = the highlight covers no code (copy nothing). File views resolve
   *  through mainSelectView's paintedSelectionText. */
  resolveCleanText?: (selection: FinishedSelection) => string | null,
) {
  // The handler identity must survive re-renders (subscribe once), but the
  // notice sink and resolver are render-scoped closures — the standard ref
  // mirror.
  const noticeRef = useRef(showNotice);
  noticeRef.current = showNotice;
  const resolveRef = useRef(resolveCleanText);
  resolveRef.current = resolveCleanText;

  useEffect(() => {
    // Sparse drag streams under-expand the renderer's selection walk —
    // see selectionClimb.ts. Applied here so every renderer that can emit
    // the event (the app's and the test harness's) carries the fix.
    patchSelectionContainerClimb(renderer);

    const onSelectionFinished = (selection: FinishedSelection) => {
      // Clean re-render first (exact content, gutters stripped, trailing
      // whitespace REAL so it survives); the painted cells are the fallback,
      // per-line trimmed because rows paint padded to the pane width.
      const clean = resolveRef.current?.(selection) ?? null;
      const text =
        clean !== null
          ? clean
          : selection
              .getSelectedText()
              .split("\n")
              .map((line) => line.trimEnd())
              .join("\n");
      if (text.trim().length === 0) {
        return; // a plain click or a whitespace-only sweep: nothing to copy
      }
      if (!copyToClipboard(text)) {
        noticeRef.current("selection too large to copy");
        return;
      }
      const count = text.split("\n").length;
      noticeRef.current(`copied ${count} line${count === 1 ? "" : "s"}`);
    };
    renderer.on("selection", onSelectionFinished);
    return () => {
      renderer.off("selection", onSelectionFinished);
    };
  }, [renderer]);

  useEffect(() => {
    // Never mid-drag: clearing while the button is down would strand the
    // release as a plain click on whatever it lands on.
    if (renderer.getSelection()?.isDragging !== true) {
      renderer.clearSelection();
    }
  }, [renderer, refreshEpoch]);
}
