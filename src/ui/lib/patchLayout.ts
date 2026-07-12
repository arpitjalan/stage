// The staging editor's cursor-addressable row model: a parsed patch flattened
// into hunk-header and line rows. useStagingController runs selection logic
// over these indexes; rendering and row heights live in the vendored diff
// renderer, mapped 1:1 onto this sequence by src/ui/lib/stagingView.ts (the
// alignment is guarded by src/hunkdiff/stagingRowMap.test.ts and the fuzzer).

import type { ParsedPatch } from "../../core/patch";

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
