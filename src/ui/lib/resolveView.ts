// Geometry/mapping between the resolve mode's conflict blocks (body-row
// spans from conflictLensPatch at Infinity context) and the vendored diff
// renderer's stack rows. The full-context lens emits exactly ONE hunk, so
// the renderer's stack-line rows align 1:1 with the lens's body-row indices
// once hunk-header rows are filtered out — the same alignment idea as
// stagingView, with a strictly simpler row model (no collapsed gaps: full
// context has none; no PatchRow twin: the mode never feeds `git apply`).

import {
  measureDiffSectionGeometry,
  type AppTheme,
  type DiffRow,
  type HighlightedDiffCode,
  type HunkDiffFile,
} from "../../hunkdiff/opentui";
import { stagingInternalFile, stagingRows } from "./stagingView";

export interface ResolveRowBounds {
  top: number;
  height: number;
}

/** Renderable body rows, aligned 1:1 with the lens's blockRows indices. */
export function resolveRows(
  file: HunkDiffFile,
  highlight: HighlightedDiffCode | null,
  theme: AppTheme,
): DiffRow[] {
  return stagingRows(file, highlight, theme).filter((row) => row.type === "stack-line");
}

/**
 * Per-body-row {top, height} in the same filtered row space. Throws on a
 * count mismatch with the lens's bodyRows — a block cursor over misaligned
 * rows would highlight (and pick!) the wrong lines, so the App's
 * PaneErrorBoundary must contain it instead.
 */
export function resolveRowBounds(
  file: HunkDiffFile,
  theme: AppTheme,
  width: number,
  wrap: boolean,
  expectedRows: number,
): ResolveRowBounds[] {
  const internal = stagingInternalFile(file);
  const geometry = measureDiffSectionGeometry(internal, "stack", true, theme, width, true, wrap);
  const bounds: ResolveRowBounds[] = [];
  let top = 0;
  for (const [index, planned] of geometry.plannedRows.entries()) {
    if (planned.row.type !== "stack-line") {
      continue;
    }
    const height = geometry.rowBounds[index]?.height ?? 1;
    bounds.push({ top, height });
    top += height;
  }
  if (bounds.length !== expectedRows) {
    throw new Error(
      `resolve row map mismatch for ${file.path ?? file.id}: renderer yields ${bounds.length} rows, the lens expects ${expectedRows} — refusing to run the block cursor over misaligned rows`,
    );
  }
  return bounds;
}
