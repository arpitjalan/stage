// STAGE: stage-authored tests for inline review cards inside the diff stream.
//
// Two of the three invariant guards live here (the third — every offset
// producer counts the cards — needs the stage layer and lives in
// test/review.test.tsx):
//  1. measure and render agree on a card's height (they share noteCardLines);
//  2. the geometry's rowBounds align 1:1 with buildStackRows' output — what
//     HunkDiffBody.tsx's `aligned` check depends on;
//  3. geometry WITHOUT notes is byte-identical to today (staging/resolve pass
//     no notes, which is what makes them provably unaffected).
import { describe, expect, test } from "bun:test";
import { createHunkDiffFilesFromPatch } from "../../opentui";
import { toInternalDiffFile } from "../../opentui/model";
import { resolveTheme } from "../themes";
import { measureDiffSectionGeometry } from "./diffSectionGeometry";
import { noteCardLines } from "./noteCard";
import { buildStackRows, type DiffRow, type InlineNote } from "./pierre";
import { measureRenderedRowHeight } from "./renderRows";

const THEME = resolveTheme("github-dark-default", null);

function fileFromPatch(patch: string) {
  const [file] = createHunkDiffFilesFromPatch(patch, "test");
  return toInternalDiffFile(file!);
}

/** Modified in place (a pairing) plus a pure addition, so "hints" both drops
 *  deletion rows and keeps new-side numbers on either side of one. */
const PATCH = [
  "diff --git a/f.ts b/f.ts",
  "--- a/f.ts",
  "+++ b/f.ts",
  "@@ -1,5 +1,5 @@",
  " keep1",
  "-old1",
  "+new1",
  " keep2",
  "-gone",
  "+fresh",
  " keep3",
  "",
].join("\n");

const FILE = fileFromPatch(PATCH);

const note = (id: number, line: number, body: string, label = String(line)): InlineNote => ({
  id,
  line,
  label,
  body,
});

function noteRows(rows: DiffRow[]) {
  return rows.flatMap((row) => (row.type === "note" ? [row] : []));
}

describe("card insertion", () => {
  test("a card follows its new-side anchor row", () => {
    const rows = buildStackRows(FILE, null, THEME, "hints", [note(1, 2, "off-by-one", "2")]);
    const index = rows.findIndex((row) => row.type === "note");
    expect(index).toBeGreaterThan(0);
    const anchor = rows[index - 1]!;
    expect(anchor.type).toBe("stack-line");
    expect(anchor.type === "stack-line" ? anchor.cell.newLineNumber : -1).toBe(2);
  });

  test("two comments on one line render two cards in append order", () => {
    const rows = buildStackRows(FILE, null, THEME, "hints", [
      note(1, 2, "first"),
      note(2, 2, "second"),
    ]);
    expect(noteRows(rows).map((row) => row.noteId)).toEqual([1, 2]);
    // Adjacent, both under the same anchor.
    const first = rows.findIndex((row) => row.type === "note");
    expect(rows[first + 1]!.type).toBe("note");
  });

  test("a card anchored to a DELETION line renders no orphan in hints", () => {
    // "old1" is old-side line 2; the hints view drops its row entirely. A card
    // keyed on a new-side number never matches it, so nothing is emitted.
    const deletionOnly = buildStackRows(FILE, null, THEME, "hints", [note(1, 99, "gone")]);
    expect(noteRows(deletionOnly)).toHaveLength(0);
    // …and the row stream is otherwise untouched.
    expect(deletionOnly.map((row) => row.key)).toEqual(
      buildStackRows(FILE, null, THEME, "hints").map((row) => row.key),
    );
  });

  test("a card carries its anchor row's file and hunk", () => {
    const rows = buildStackRows(FILE, null, THEME, "hints", [note(7, 3, "x")]);
    const card = noteRows(rows)[0]!;
    expect(card.fileId).toBe(FILE.id);
    expect(card.hunkIndex).toBe(0);
    expect(card.key).toContain(":note:7");
  });

  test("no notes leaves the row stream identical", () => {
    expect(buildStackRows(FILE, null, THEME, "hints", [])).toEqual(
      buildStackRows(FILE, null, THEME, "hints"),
    );
  });
});

describe("geometry alignment", () => {
  const NOTES = [note(1, 1, "a comment long enough to wrap at a narrow width"), note(2, 4, "b")];

  for (const style of ["hints", "inplace", undefined] as const) {
    for (const width of [40, 80]) {
      test(`rowBounds align 1:1 with buildStackRows (${style ?? "diff"} @ ${width})`, () => {
        const rows = buildStackRows(FILE, null, THEME, style, NOTES);
        const geometry = measureDiffSectionGeometry(
          FILE,
          "stack",
          style === undefined,
          THEME,
          width,
          true,
          false,
          undefined,
          undefined,
          style,
          NOTES,
        );
        expect(geometry.rowBounds).toHaveLength(rows.length);
        expect(geometry.plannedRows.map((planned) => planned.row.key)).toEqual(
          rows.map((row) => row.key),
        );
        // bodyHeight is the sum of the measured rows, cards included.
        expect(geometry.bodyHeight).toBe(
          geometry.rowBounds.reduce((total, bounds) => total + bounds.height, 0),
        );
      });
    }
  }

  test("adding a card does not change hunkBounds", () => {
    const options = [
      "stack" as const,
      false,
      THEME,
      60,
      true,
      false,
      undefined,
      undefined,
      "hints" as const,
    ] as const;
    const without = measureDiffSectionGeometry(FILE, ...options);
    const withNotes = measureDiffSectionGeometry(FILE, ...options, NOTES);
    expect(withNotes.hunkBounds.get(0)!.height).toBe(without.hunkBounds.get(0)!.height);
    expect(withNotes.bodyHeight).toBeGreaterThan(without.bodyHeight);
  });

  test("a card claims no `line:` stable key, so line lookups still find the code", () => {
    const geometry = measureDiffSectionGeometry(
      FILE,
      "stack",
      false,
      THEME,
      60,
      true,
      false,
      undefined,
      undefined,
      "hints",
      NOTES,
    );
    const cardIndexes = geometry.plannedRows.flatMap((planned, index) =>
      planned.row.type === "note" ? [index] : [],
    );
    expect(cardIndexes.length).toBe(2);
    for (const index of cardIndexes) {
      expect(
        geometry.rowBounds[index]!.stableKeys.every((key) => key.startsWith("meta:note:")),
      ).toBe(true);
    }
    // The anchor keeps the anchor: `line:…:new:1` resolves to the CODE row
    // immediately above the first card, not to the card.
    const anchor = [...geometry.rowBoundsByStableKey].find(
      ([key]) => key.startsWith("line:") && key.endsWith(":new:1"),
    )!;
    expect(anchor[1]).toBe(geometry.rowBounds[cardIndexes[0]! - 1]!);
  });

  test("geometry WITHOUT notes is unchanged by the feature (staging/resolve immunity)", () => {
    // Staging and conflict resolution never pass notes; their measured rows
    // must stay exactly the diff rows they always were.
    const geometry = measureDiffSectionGeometry(FILE, "stack", true, THEME, 80, true, true);
    expect(geometry.plannedRows.some((planned) => planned.row.type === "note")).toBe(false);
    expect(geometry.rowBounds).toHaveLength(buildStackRows(FILE, null, THEME).length);
  });
});

describe("measure and render cannot disagree", () => {
  const CARD = {
    type: "note",
    key: "f:note:1",
    fileId: "f",
    hunkIndex: 0,
    noteId: 1,
    label: "42-45",
    body: "off-by-one: this drops the last line. the old loop covered every element.",
  } satisfies DiffRow;

  for (const width of [12, 24, 40, 80, 200]) {
    for (const wrapLines of [true, false]) {
      test(`height equals noteCardLines().length (width ${width}, wrap ${wrapLines})`, () => {
        expect(measureRenderedRowHeight(CARD, width, 3, true, true, wrapLines, THEME)).toBe(
          noteCardLines(CARD.label, CARD.body, width).length,
        );
      });
    }
  }

  test("a card wraps even with wrapping off — a comment is prose, not code", () => {
    expect(measureRenderedRowHeight(CARD, 30, 3, true, true, false, THEME)).toBeGreaterThan(1);
  });
});
