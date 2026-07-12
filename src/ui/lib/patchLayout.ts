// Pure layout math for the staging editor, shared by the PatchEditor component
// (rendering) and useStagingController (wrap-aware page strides). One module so
// the two sides can never derive different widths/heights from the same inputs.

import type { ParsedPatch } from "../../core/patch";
import { wrapText } from "../../lib/text";

/** One navigable row in the patch editor: a hunk header or a diff line. */
export type PatchRow =
  | { type: "hunk"; hunkIndex: number; label: string }
  | {
      type: "line";
      hunkIndex: number;
      /** Index into ParsedPatch.hunks[hunkIndex].lines. */
      lineIndex: number;
      kind: "context" | "add" | "del";
      oldNo: number | null;
      newNo: number | null;
      text: string;
    };

/** PatchEditor's width inside StagingPane (one column of pane chrome). */
export function stagingEditorWidth(paneWidth: number) {
  return Math.max(20, paneWidth - 1);
}

/** The content-column width for a given editor width (numbers gutter + sign). */
export function patchTextWidth(rows: PatchRow[], width: number) {
  const maxLineNo = rows.reduce(
    (max, row) => (row.type === "line" ? Math.max(max, row.oldNo ?? 0, row.newNo ?? 0) : max),
    1,
  );
  const numberWidth = String(maxLineNo).length;
  return { numberWidth, textWidth: Math.max(1, width - (numberWidth * 2 + 5)) };
}

/**
 * Visual height of one row when wrapping. MUST agree with PatchRowView's
 * rendered line count (both sides derive breaks from wrapText over the same
 * sanitized text; wrapTokens partitions identically) — cursor scrolling and
 * page strides drift otherwise.
 */
export function patchRowHeight(row: PatchRow, textWidth: number) {
  return row.type === "hunk" ? 1 : wrapText(row.text, textWidth).length;
}

/** Flatten a parsed patch into cursor-addressable rows with computed line numbers. */
export function buildPatchRows(patch: ParsedPatch): PatchRow[] {
  const rows: PatchRow[] = [];

  patch.hunks.forEach((hunk, hunkIndex) => {
    rows.push({
      type: "hunk",
      hunkIndex,
      label: `@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@${hunk.heading}`,
    });

    let oldNo = hunk.oldStart;
    let newNo = hunk.newStart;
    hunk.lines.forEach((line, lineIndex) => {
      rows.push({
        type: "line",
        hunkIndex,
        lineIndex,
        kind: line.kind,
        oldNo: line.kind === "add" ? null : oldNo,
        newNo: line.kind === "del" ? null : newNo,
        text: line.text,
      });
      if (line.kind !== "add") {
        oldNo += 1;
      }
      if (line.kind !== "del") {
        newNo += 1;
      }
    });
  });

  return rows;
}
