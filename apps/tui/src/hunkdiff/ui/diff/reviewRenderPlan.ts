// Vendored from hunk (https://github.com/modem-dev/hunk, MIT) at 059dd13; local changes marked STAGE:.
// STAGE: inline agent-note planning excised (agentAnnotations import, VisibleAgentNote placements,
// STAGE: the "inline-note" PlannedReviewRow variant, noteGuideSide, and annotation matching helpers)
import { diffHunkId } from "../lib/ids";
import type { DiffRow } from "./pierre";

export type PlannedReviewRow = {
  kind: "diff-row";
  key: string;
  // STAGE: the full resolution order, preferred key first — geometry reads it
  // as-is. It used to be split into stableKey + a sliced stableAliasKeys and
  // rejoined downstream, which allocated three arrays per row to say one thing.
  stableKeys: string[];
  fileId: string;
  hunkIndex: number;
  row: DiffRow;
  anchorId?: string;
};

/** Deduplicate stable row anchors while preserving the preferred resolution order. */
function uniqueStableKeys(keys: Array<string | undefined>) {
  const next: string[] = [];
  const seen = new Set<string>();

  for (const key of keys) {
    if (!key || seen.has(key)) {
      continue;
    }

    seen.add(key);
    next.push(key);
  }

  return next;
}

/** Build the file-scoped stable anchor for one old-side source line. */
function oldLineStableKey(hunkIndex: number, lineNumber?: number) {
  return lineNumber === undefined ? undefined : `line:${hunkIndex}:old:${lineNumber}`;
}

/** Build the file-scoped stable anchor for one new-side source line. */
function newLineStableKey(hunkIndex: number, lineNumber?: number) {
  return lineNumber === undefined ? undefined : `line:${hunkIndex}:new:${lineNumber}`;
}

/** Build the file-scoped stable anchor for one context row shared by both sides. */
function contextLineStableKey(hunkIndex: number, oldLineNumber?: number, newLineNumber?: number) {
  return oldLineNumber === undefined || newLineNumber === undefined
    ? undefined
    : `line:${hunkIndex}:context:${oldLineNumber}:${newLineNumber}`;
}

/** Resolve the stable anchor keys for one rendered diff row across split and stack layouts. */
function diffRowStableKeys(row: DiffRow) {
  // STAGE: inline review cards anchor on `meta:`, matching the collapsed /
  // hunk-header convention. It must NOT be `line:`-prefixed: rowBoundsByStableKey
  // is first-write-wins and three consumers suffix-scan `line:…:new:<n>` to
  // locate a line's row, which would then resolve to the card below it.
  if (row.type === "note") {
    return [`meta:note:${row.noteId}`];
  }

  if (row.type === "collapsed") {
    return [`meta:collapsed:${row.position}:${row.hunkIndex}`];
  }

  if (row.type === "hunk-header") {
    return [`meta:hunk-header:${row.hunkIndex}`];
  }

  if (row.type === "split-line") {
    const contextKey = contextLineStableKey(
      row.hunkIndex,
      row.left.lineNumber,
      row.right.lineNumber,
    );

    if (row.left.kind === "context" && row.right.kind === "context") {
      return uniqueStableKeys([
        contextKey,
        newLineStableKey(row.hunkIndex, row.right.lineNumber),
        oldLineStableKey(row.hunkIndex, row.left.lineNumber),
      ]);
    }

    // Prefer the old-side line so split→stack toggles stay near the same vertical position even
    // when one large change block expands into many deletions followed by many additions.
    return uniqueStableKeys([
      oldLineStableKey(row.hunkIndex, row.left.lineNumber),
      newLineStableKey(row.hunkIndex, row.right.lineNumber),
    ]);
  }

  const contextKey = contextLineStableKey(
    row.hunkIndex,
    row.cell.oldLineNumber,
    row.cell.newLineNumber,
  );

  if (row.cell.kind === "context") {
    return uniqueStableKeys([
      contextKey,
      newLineStableKey(row.hunkIndex, row.cell.newLineNumber),
      oldLineStableKey(row.hunkIndex, row.cell.oldLineNumber),
    ]);
  }

  return uniqueStableKeys([
    newLineStableKey(row.hunkIndex, row.cell.newLineNumber),
    oldLineStableKey(row.hunkIndex, row.cell.oldLineNumber),
  ]);
}

function rowCanAnchorHunk(row: DiffRow, showHunkHeaders: boolean) {
  if (showHunkHeaders) {
    return row.type === "hunk-header";
  }

  // STAGE: a review card is not code; anchoring hunk navigation on one would
  // scroll to the comment instead of the changed line it sits under.
  if (row.type === "collapsed" || row.type === "hunk-header" || row.type === "note") {
    return false;
  }

  // Synthesized collapsed-gap rows carry the neighbor hunk's index for placement,
  // but anchoring on them would scroll navigation to the top of the expanded gap
  // instead of the actual changed code.
  return row.isExpansionRow !== true;
}

/**
 * Build the explicit presentational row plan for one file diff body.
 * The plan always preserves diff-row order.
 */
export function buildReviewRenderPlan({
  fileId,
  rows,
  showHunkHeaders,
  selectedHunkIndex: _selectedHunkIndex,
}: {
  fileId: string;
  rows: DiffRow[];
  showHunkHeaders: boolean;
  selectedHunkIndex?: number;
}) {
  const plannedRows: PlannedReviewRow[] = [];
  const anchoredHunks = new Set<number>();

  for (const row of rows) {
    const shouldAnchorHunk =
      rowCanAnchorHunk(row, showHunkHeaders) && !anchoredHunks.has(row.hunkIndex);
    const anchorId = shouldAnchorHunk ? diffHunkId(fileId, row.hunkIndex) : undefined;
    const diffStableKeys = diffRowStableKeys(row);
    // Never empty: geometry indexes [0] as the row's preferred identity.
    const stableKeys = diffStableKeys.length > 0 ? diffStableKeys : [`row:${row.key}`];

    if (shouldAnchorHunk) {
      anchoredHunks.add(row.hunkIndex);
    }

    plannedRows.push({
      kind: "diff-row",
      key: `diff-row:${row.key}`,
      stableKeys,
      fileId: row.fileId,
      hunkIndex: row.hunkIndex,
      row,
      anchorId,
    });
  }

  return plannedRows;
}
