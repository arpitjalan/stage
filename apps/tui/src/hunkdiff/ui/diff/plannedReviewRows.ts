// Vendored from hunk (https://github.com/modem-dev/hunk, MIT) at 059dd13; local changes marked STAGE:.
import type { LayoutMode } from "../../core/types";
// STAGE: the inline review card's height helper — shared with renderRows.
import { noteCardLines } from "./noteCard";
import type { SectionGeometry, VerticalBounds } from "../lib/diffSpatial";
import { reviewRowId } from "../lib/ids";
import type { PlannedReviewRow } from "./reviewRenderPlan";

/** Layout inputs needed to turn one planned review row into concrete terminal height. */
export interface PlannedReviewRowLayoutOptions {
  showHunkHeaders: boolean;
  layout: Exclude<LayoutMode, "auto">;
  width: number;
}

/**
 * Visible bounds for one hunk within a file section body.
 *
 * The row ids let DiffPane upgrade from planned measurements to exact mounted measurements later.
 */
export interface PlannedHunkBounds extends VerticalBounds {
  startRowId: string;
  endRowId: string;
}

/** Aggregate geometry for one file section measured from planned review rows. */
export type PlannedSectionGeometry = SectionGeometry<PlannedHunkBounds>;

/** Return whether this planned row should count toward a hunk's own visible extent. */
export function plannedReviewRowContributesToHunkBounds(row: PlannedReviewRow) {
  // STAGE: a review card is chrome the reviewer added, not diff content —
  // counting it would inflate the hunk's height and its navigation bounds.
  if (row.row.type === "note") {
    return false;
  }

  // Collapsed gap rows sit outside hunk bodies, so they affect total section height but not a
  // hunk's own visible extent. Expanded rows share that property: they fill a gap, not a hunk.
  if (row.row.type === "collapsed") {
    return false;
  }

  if (
    (row.row.type === "split-line" || row.row.type === "stack-line") &&
    row.row.isExpansionRow === true
  ) {
    return false;
  }

  return true;
}

/** Measure how many terminal rows one planned review row will occupy once rendered. */
export function plannedReviewRowHeight(
  row: PlannedReviewRow,
  { showHunkHeaders, width }: PlannedReviewRowLayoutOptions,
) {
  // STAGE: a review card wraps, so its height is never 1. This walk is only
  // reached by measurePlannedSectionGeometry (the live path measures through
  // renderRows), but the two must not disagree — both call noteCardLines.
  //
  // The card's own `layout` decides docking, NOT this option bag's: a row
  // records which builder emitted it, and only that is guaranteed to match the
  // stream it will be painted into.
  if (row.row.type === "note") {
    return noteCardLines(row.row.label, row.row.body, width, row.row.layout).length;
  }

  if (row.row.type === "hunk-header") {
    return showHunkHeaders ? 1 : 0;
  }

  return 1;
}

/** Check whether a planned row will produce any visible output at all. */
export function plannedReviewRowVisible(
  row: PlannedReviewRow,
  options: PlannedReviewRowLayoutOptions,
) {
  return plannedReviewRowHeight(row, options) > 0;
}

/**
 * Walk one file's planned rows and derive section geometry plus hunk-local bounds.
 *
 * `top` is measured in section-body rows, so callers can add the file section offset later.
 */
export function measurePlannedSectionGeometry(
  plannedRows: PlannedReviewRow[],
  options: PlannedReviewRowLayoutOptions,
): PlannedSectionGeometry {
  const hunkAnchorRows = new Map<number, number>();
  const hunkBounds = new Map<number, PlannedHunkBounds>();
  let bodyHeight = 0;

  for (const row of plannedRows) {
    if (row.kind === "diff-row" && row.anchorId && !hunkAnchorRows.has(row.hunkIndex)) {
      // Track the renderer's anchor row separately from the full hunk bounds so navigation can
      // still target the same semantic row when headers are hidden.
      hunkAnchorRows.set(row.hunkIndex, bodyHeight);
    }

    const rowHeight = plannedReviewRowHeight(row, options);

    if (rowHeight > 0 && plannedReviewRowContributesToHunkBounds(row)) {
      const rowId = reviewRowId(row.key);
      const existingBounds = hunkBounds.get(row.hunkIndex);

      if (existingBounds) {
        // Extend the current hunk through the latest visible row that belongs to it.
        existingBounds.endRowId = rowId;
        existingBounds.height += rowHeight;
      } else {
        // Seed the first visible row for this hunk; later rows will widen the bounds.
        hunkBounds.set(row.hunkIndex, {
          top: bodyHeight,
          height: rowHeight,
          startRowId: rowId,
          endRowId: rowId,
        });
      }
    }

    bodyHeight += rowHeight;
  }

  return {
    bodyHeight,
    hunkAnchorRows,
    hunkBounds,
  };
}
