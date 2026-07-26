// The SPLIT counterpart of hunkdiff/stagingRowMap.test.ts: a guarded row map,
// asserted rather than assumed.
//
// Stack has exactly one of these because a stack row IS a line. Split has two
// independent columns per row, the row is as tall as the TALLER one, and every
// consumer of the select model — cursor, range, yank, comment anchor, mouse
// copy — reaches the text through `sideCell(row, side).textSide` handed to
// `renderCodeOnlyPlannedRowText`. Two things must therefore hold, and neither
// is self-evident from either side alone:
//
//  1. measureDiffSectionGeometry("split") aligns 1:1 with buildSplitRows — the
//     index space the cursor addresses IS the array HunkDiffBody mounts;
//  2. sideCell and renderCodeOnlyPlannedRowText agree, for every row × side,
//     about whether that column holds a line and what its text is. A row that
//     is live in one column and an `empty` filler in the other is routine, so
//     "the row has text" and "this column has text" are different questions.
//
// The WRAPPING fixture is the one that earns its keep: two columns wrapping to
// different heights is where a helper that measured the wrong pane, or counted
// the row at one column's height, goes unnoticed.

import { describe, expect, test } from "bun:test";
import { newDiffViewBudget, patchToDiffFiles } from "../../core/diffs";
import {
  measureDiffSectionGeometry,
  renderCodeOnlyPlannedRowText,
  resolveTheme,
  toInternalDiffFile,
  type DiffSectionGeometry,
  type HunkDiffFile,
  type InlineNote,
} from "../../hunkdiff/opentui";
import { buildSplitRows } from "../../hunkdiff/ui/diff/pierre";
import { sideCell, type SelectSide } from "./mainSelectView";

const THEME = resolveTheme("github-dark-default", null);
const TEXT_SIDE = { old: "left", new: "right" } as const;

function fileFromPatch(body: string[]): HunkDiffFile {
  return patchToDiffFiles(
    ["diff --git a/f.ts b/f.ts", "--- a/f.ts", "+++ b/f.ts", ...body, ""].join("\n"),
    "splitrowmap",
    newDiffViewBudget(),
  )[0]!;
}

/**
 * Unequal sides, twice: a deletion paired with an addition, a deletion with
 * nothing opposite it (empty RIGHT cell), and an addition with nothing
 * opposite it (empty LEFT cell). Both filler orientations, in one file.
 */
const UNEVEN = fileFromPatch([
  "@@ -1,5 +1,5 @@",
  " alpha",
  "-old-one",
  "-old-two",
  "+new-one",
  " bravo",
  "+new-extra",
  " charlie",
]);

/**
 * Both columns long enough to wrap at the widths below, to DIFFERENT heights:
 * the deletion is one wrapped line where the addition is three, and the next
 * pair reverses it. A row's height is max(left, right), and the short column's
 * missing visual lines are padding, not content.
 */
const WRAPPED = fileFromPatch([
  "@@ -1,5 +1,5 @@",
  " short context",
  "-tiny",
  `+${Array.from({ length: 12 }, (_, i) => `word${i}`).join(" ")}`,
  " middle",
  `-${Array.from({ length: 14 }, (_, i) => `gone${i}`).join(" ")}`,
  "+brief",
  " tail",
]);

/** A comment card on new-side line 3 — cards are ROWS, and they dock under the
 *  new-side pane in split, so the map has to count them like any other. */
const NOTES: InlineNote[] = [{ id: 1, line: 3, label: "3", body: "a card, in the row stream" }];

function geometryOf(file: HunkDiffFile, width: number, wrap: boolean, notes?: InlineNote[]) {
  return measureDiffSectionGeometry(
    toInternalDiffFile(file),
    "split",
    true,
    THEME,
    width,
    true,
    wrap,
    undefined,
    undefined,
    undefined,
    notes,
  );
}

function codeText(
  geometry: DiffSectionGeometry,
  index: number,
  width: number,
  wrap: boolean,
  side: SelectSide,
) {
  return renderCodeOnlyPlannedRowText(geometry.plannedRows[index]!, {
    width,
    lineNumberDigits: geometry.lineNumberDigits,
    showLineNumbers: true,
    showHunkHeaders: true,
    wrapLines: wrap,
    codeHorizontalOffset: 0,
    theme: THEME,
    side: TEXT_SIDE[side],
  });
}

const CASES = [
  { name: "uneven", file: UNEVEN, wrap: false, widths: [80, 120] },
  { name: "uneven + card", file: UNEVEN, wrap: false, widths: [80], notes: NOTES },
  { name: "wrapped", file: WRAPPED, wrap: true, widths: [60, 80, 100] },
  { name: "wrapped + card", file: WRAPPED, wrap: true, widths: [60, 100], notes: NOTES },
] as const;

describe("split row map", () => {
  for (const { name, file, wrap, widths, notes } of CASES.map((entry) => ({
    notes: undefined as InlineNote[] | undefined,
    ...entry,
  }))) {
    for (const width of widths) {
      test(`geometry aligns 1:1 with buildSplitRows (${name} @ ${width})`, () => {
        const internal = toInternalDiffFile(file);
        const rows = buildSplitRows(internal, null, THEME, notes);
        const geometry = geometryOf(file, width, wrap, notes);

        // The fixture really does exercise what this is about.
        expect(rows.some((row) => row.type === "split-line")).toBe(true);
        expect(rows.some((row) => row.type === "note")).toBe(notes !== undefined);

        expect(geometry.rowBounds).toHaveLength(rows.length);
        expect(geometry.plannedRows.map((planned) => planned.row.key)).toEqual(
          rows.map((row) => row.key),
        );
        // Tops are cumulative heights — no row overlaps or skips its neighbour.
        let top = 0;
        for (const bounds of geometry.rowBounds) {
          expect(bounds.top).toBe(top);
          top += bounds.height;
        }
        expect(geometry.bodyHeight).toBe(top);
      });

      test(`sideCell and the rendered text agree per column (${name} @ ${width})`, () => {
        const geometry = geometryOf(file, width, wrap, notes);
        let liveCells = 0;
        let fillers = 0;

        for (const [index, planned] of geometry.plannedRows.entries()) {
          const bounds = geometry.rowBounds[index]!;
          for (const side of ["old", "new"] as SelectSide[]) {
            const cell = sideCell(planned, side);
            const lines = codeText(geometry, index, width, wrap, side);
            if (cell === null) {
              // Structural rows and `empty` fillers: nothing to rest on, and
              // nothing for a yank or a comment anchor to take.
              fillers += 1;
              expect(lines).toEqual([]);
              continue;
            }
            liveCells += 1;
            // The projection's spans and the rendered text are the same line.
            expect(lines.join("")).toBe(cell.spans.map((span) => span.text).join(""));
            // A column never renders taller than its row: the row is as tall as
            // the OTHER column when that one wraps further.
            expect(lines.length).toBeLessThanOrEqual(bounds.height);
            if (cell.kind === "context") {
              // One UNCHANGED line rendered twice: both numbers name it, just
              // as a stack row reports them. Without the counterpart, a
              // left-column comment on an unchanged line files as a deletion.
              expect(cell.oldLineNumber).toBeGreaterThan(0);
              expect(cell.newLineNumber).toBeGreaterThan(0);
            } else {
              // A CHANGED row's two columns are two different lines, so the
              // addressed number belongs to the addressed column only.
              expect(side === "old" ? cell.newLineNumber : cell.oldLineNumber).toBeUndefined();
            }
          }
        }
        // Both branches were actually taken (a fixture that lost its fillers,
        // or a geometry that lost its rows, would pass every check above).
        expect(liveCells).toBeGreaterThan(0);
        expect(fillers).toBeGreaterThan(0);
      });
    }
  }

  test("a wrapped row is as tall as its TALLER column, either orientation", () => {
    const width = 60;
    const geometry = geometryOf(WRAPPED, width, true);
    const heights = geometry.plannedRows.map((planned, index) => ({
      left: codeText(geometry, index, width, true, "old").length,
      right: codeText(geometry, index, width, true, "new").length,
      height: geometry.rowBounds[index]!.height,
      type: planned.row.type,
    }));
    const lines = heights.filter((entry) => entry.type === "split-line");

    // The fixture wraps, and in BOTH directions — a row taller on the left and
    // a row taller on the right. Two columns of equal height would let a
    // helper that measured the wrong pane pass.
    expect(lines.some((entry) => entry.left > entry.right && entry.left > 1)).toBe(true);
    expect(lines.some((entry) => entry.right > entry.left && entry.right > 1)).toBe(true);
    for (const entry of lines) {
      expect(entry.height).toBe(Math.max(entry.left, entry.right));
    }
  });
});
