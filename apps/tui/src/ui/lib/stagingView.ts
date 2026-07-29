// Geometry/mapping between stage's staging cursor (PatchRow indexes from
// buildPatchRows) and the vendored diff renderer's stack rows. One module
// consumed by BOTH useStagingController (wrap-aware page strides) and
// StagingPane (rendering + scroll-follow) so the two sides can never derive
// different widths or row heights from the same inputs.
//
// Alignment invariant (golden-tested in src/hunkdiff/stagingRowMap.test.ts,
// fuzz-tested in src/core/patch.fuzz.test.ts): for a file built from the same
// patch text, buildStackRows minus its `collapsed` gap rows aligns 1:1 with
// stage's buildPatchRows — hunk ↔ hunk-header, line ↔ stack-line, same order.
// Collapsed rows are pure gap markers that only ever sit immediately before a
// hunk-header, so skipping them can never desynchronize the line mapping.

import type { PatchRow } from "./patchLayout";
import {
  buildStackRows,
  findMaxLineNumber,
  measureDiffSectionGeometry,
  toInternalDiffFile,
  type AppTheme,
  type DiffRow,
  type HighlightedDiffCode,
  type HunkDiffFile,
  type InternalDiffFile,
} from "../../hunkdiff/opentui";

/** One row's visual placement, indexed 1:1 with stage's PatchRow list. */
export interface StagingRowBounds {
  top: number;
  height: number;
}

// toInternalDiffFile returns a fresh object per call, but hunkdiff caches
// section geometry in a WeakMap keyed by the internal file object — reuse one
// internal file per staging file so per-keypress geometry calls stay cache hits.
const INTERNAL_FILES = new WeakMap<HunkDiffFile, InternalDiffFile>();

/** The renderer-model twin of one staging file (stable identity per file). */
export function stagingInternalFile(file: HunkDiffFile): InternalDiffFile {
  let internal = INTERNAL_FILES.get(file);
  if (!internal) {
    internal = toInternalDiffFile(file);
    INTERNAL_FILES.set(file, internal);
  }
  return internal;
}

/** The staging view's row width inside StagingPane (one column of pane chrome). */
export function stagingViewWidth(paneWidth: number) {
  return Math.max(20, paneWidth - 1);
}

/**
 * The renderer row kinds the staging cursor maps onto PatchRow, as an
 * ALLOW-LIST rather than a "not collapsed" deny-list — both this predicate's
 * callers (stagingRows and stagingRowBounds) map positionally onto PatchRow, so
 * ANY row the mapping does not name would desync it. Collapsed gaps are the
 * only other type buildStackRows emits today; `note` cards can too, and though
 * stagingView never supplies notes (staging is structurally note-free), a
 * future accident would be silently dropped here instead of throwing the count
 * mismatch in stagingRowBounds. The two callers MUST share this — a deny-list
 * that drifted between them would count differently and fire that throw
 * spuriously.
 */
export function isStagingMappedRow(row: { type: string }): boolean {
  return row.type === "hunk-header" || row.type === "stack-line";
}

/** Renderable stack rows for the staging editor, aligned 1:1 with PatchRow indexes. */
export function stagingRows(
  file: HunkDiffFile,
  highlight: HighlightedDiffCode | null,
  theme: AppTheme,
): DiffRow[] {
  return buildStackRows(stagingInternalFile(file), highlight, theme).filter(isStagingMappedRow);
}

/**
 * Gutter digits for DiffRowView. Must equal what geometry measured with, or
 * wrapped heights drift: the row plan uses findMaxLineNumberInRows seeded with
 * findMaxLineNumber(file), and the seed (hunk start + count = one past the last
 * line on either side) always dominates every row's own line number, so the
 * seed alone is exact.
 */
export function stagingLineNumberDigits(file: HunkDiffFile) {
  return String(findMaxLineNumber(stagingInternalFile(file))).length;
}

// The renderer's stack-cell kinds, keyed by stage's PatchRow line kinds.
const STACK_KIND: Record<string, string> = {
  context: "context",
  add: "addition",
  del: "deletion",
};

/**
 * Full per-row verification of the alignment invariant, run once per staging
 * load (loadStagingState) — the count-only checks in stagingRowBounds and
 * StagingView guard later renders, but only this proves the CONTENT of every
 * row matches before the cursor is allowed to operate. Returns a description
 * of the first divergence, or null when aligned.
 */
export function stagingAlignmentError(
  rows: PatchRow[],
  file: HunkDiffFile,
  theme: AppTheme,
): string | null {
  const stack = stagingRows(file, null, theme);
  if (stack.length !== rows.length) {
    return `row count ${stack.length} != ${rows.length}`;
  }
  for (const [index, row] of rows.entries()) {
    const other = stack[index]!;
    if (row.type === "hunk") {
      if (other.type !== "hunk-header" || other.hunkIndex !== row.hunkIndex) {
        return `row ${index}: expected hunk header ${row.hunkIndex}, renderer has ${other.type}`;
      }
      continue;
    }
    if (other.type !== "stack-line" || other.hunkIndex !== row.hunkIndex) {
      return `row ${index}: expected line in hunk ${row.hunkIndex}, renderer has ${other.type}`;
    }
    const cell = other.cell;
    if (cell.kind !== STACK_KIND[row.kind]) {
      return `row ${index}: kind ${row.kind} vs renderer ${cell.kind}`;
    }
    if ((cell.oldLineNumber ?? null) !== row.oldNo || (cell.newLineNumber ?? null) !== row.newNo) {
      return `row ${index}: line numbers ${row.oldNo}/${row.newNo} vs renderer ${cell.oldLineNumber}/${cell.newLineNumber}`;
    }
  }
  return null;
}

/**
 * Per-row {top, height} aligned 1:1 with stage's PatchRow indexes. Heights come
 * from the renderer's measured geometry; tops are prefix sums over the FILTERED
 * sequence, because the staging editor does not render collapsed gap rows.
 *
 * Geometry measures unhighlighted spans while StagingView renders highlighted
 * ones — safe because highlighting only recolors the same tab-expanded text,
 * so wrap line counts agree.
 *
 * Throws when the filtered row count disagrees with the caller's PatchRow
 * count: a staging cursor operating on misaligned rows could stage the wrong
 * lines, so the App's PaneErrorBoundary must turn this into a contained
 * fallback instead.
 */
export function stagingRowBounds(
  file: HunkDiffFile,
  theme: AppTheme,
  width: number,
  wrap: boolean,
  expectedRows: number,
): StagingRowBounds[] {
  const internal = stagingInternalFile(file);
  const geometry = measureDiffSectionGeometry(internal, "stack", true, theme, width, true, wrap);

  // geometry.rowBounds[i] pairs with geometry.plannedRows[i] (one bounds entry
  // is pushed per planned row), so filtering both by the planned row's type
  // keeps heights matched to the rows StagingView actually renders.
  const bounds: StagingRowBounds[] = [];
  let top = 0;
  for (const [index, planned] of geometry.plannedRows.entries()) {
    // The SAME allow-list stagingRows uses (see isStagingMappedRow) — the two
    // must filter identically or their counts disagree and the check below
    // throws on rows that are actually aligned.
    if (!isStagingMappedRow(planned.row)) {
      continue;
    }
    const height = geometry.rowBounds[index]?.height ?? 1;
    bounds.push({ top, height });
    top += height;
  }

  if (bounds.length !== expectedRows) {
    throw new Error(
      `staging row map mismatch for ${file.path ?? file.id}: renderer yields ${bounds.length} rows, patch editor expects ${expectedRows} — refusing to run the cursor over misaligned rows`,
    );
  }

  return bounds;
}
