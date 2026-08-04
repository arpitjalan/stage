// Vendored from hunk (https://github.com/modem-dev/hunk, MIT) at 059dd13; local changes marked STAGE:.
// STAGE: inline-note and note-guide test fixtures/assertions excised (agent notes feature removed)
import { describe, expect, test } from "bun:test";
import { reviewRowId } from "../lib/ids";
import type { PlannedReviewRow } from "./reviewRenderPlan";
import {
  measurePlannedSectionGeometry,
  plannedReviewRowHeight,
  plannedReviewRowVisible,
} from "./plannedReviewRows";

const baseOptions = {
  showHunkHeaders: true,
  layout: "split",
  width: 100,
} as const;

function hunkHeader(key: string, hunkIndex: number, anchorId?: string): PlannedReviewRow {
  return {
    kind: "diff-row",
    key,
    stableKeys: [key],
    fileId: "file-1",
    hunkIndex,
    anchorId,
    row: {
      type: "hunk-header",
      key,
      fileId: "file-1",
      hunkIndex,
      text: "@@ -1,1 +1,1 @@",
    },
  };
}

function collapsedRow(key: string, hunkIndex: number): PlannedReviewRow {
  return {
    kind: "diff-row",
    key,
    stableKeys: [key],
    fileId: "file-1",
    hunkIndex,
    row: {
      type: "collapsed",
      key,
      fileId: "file-1",
      hunkIndex,
      text: "⋯",
      position: "before",
      oldRange: [1, 1],
      newRange: [1, 1],
    },
  };
}

function splitLine(key: string, hunkIndex: number, anchorId?: string): PlannedReviewRow {
  return {
    kind: "diff-row",
    key,
    stableKeys: [key],
    fileId: "file-1",
    hunkIndex,
    anchorId,
    row: {
      type: "split-line",
      key,
      fileId: "file-1",
      hunkIndex,
      left: {
        kind: "deletion",
        sign: "-",
        lineNumber: 1,
        spans: [{ text: "old" }],
      },
      right: {
        kind: "addition",
        sign: "+",
        lineNumber: 1,
        spans: [{ text: "new" }],
      },
    },
  };
}

describe("planned review row geometry", () => {
  test("row height and visibility match the terminal rows each planned row renders", () => {
    expect(plannedReviewRowHeight(hunkHeader("header", 0), baseOptions)).toBe(1);
    expect(
      plannedReviewRowHeight(hunkHeader("header", 0), {
        ...baseOptions,
        showHunkHeaders: false,
      }),
    ).toBe(0);
    expect(
      plannedReviewRowVisible(hunkHeader("header", 0), {
        ...baseOptions,
        showHunkHeaders: false,
      }),
    ).toBe(false);
    expect(plannedReviewRowHeight(splitLine("line", 0), baseOptions)).toBe(1);
  });

  test("measured hunk bounds ignore collapsed gaps", () => {
    const rows = [
      hunkHeader("h0", 0, "hunk-0"),
      splitLine("line-0", 0),
      collapsedRow("gap", 0),
      splitLine("line-0b", 0),
      hunkHeader("h1", 1, "hunk-1"),
      splitLine("line-1", 1),
    ];

    const measured = measurePlannedSectionGeometry(rows, baseOptions);

    expect(measured.bodyHeight).toBe(6);
    expect(measured.hunkAnchorRows.get(0)).toBe(0);
    expect(measured.hunkAnchorRows.get(1)).toBe(4);
    expect(measured.hunkBounds.get(0)).toEqual({
      top: 0,
      height: 3,
      startRowId: reviewRowId("h0"),
      endRowId: reviewRowId("line-0b"),
    });
    expect(measured.hunkBounds.get(1)).toEqual({
      top: 4,
      height: 2,
      startRowId: reviewRowId("h1"),
      endRowId: reviewRowId("line-1"),
    });
  });

  test("hidden hunk headers can anchor navigation without widening visible hunk bounds", () => {
    const rows = [hunkHeader("h0", 0, "hunk-0"), splitLine("line-0", 0)];

    const measured = measurePlannedSectionGeometry(rows, {
      ...baseOptions,
      showHunkHeaders: false,
    });

    expect(measured.bodyHeight).toBe(1);
    expect(measured.hunkAnchorRows.get(0)).toBe(0);
    expect(measured.hunkBounds.get(0)).toEqual({
      top: 0,
      height: 1,
      startRowId: reviewRowId("line-0"),
      endRowId: reviewRowId("line-0"),
    });
  });
});
