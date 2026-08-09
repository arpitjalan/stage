// STAGE: stage-authored tests for inline review cards inside the diff stream.
//
// Two of the three invariant guards live here (the third — every offset
// producer counts the cards — needs the stage layer and lives in
// test/review.test.tsx):
//  1. measure and render agree on a card's height (they share noteCardLines);
//  2. the geometry's rowBounds align 1:1 with the row builders' output — what
//     HunkDiffBody.tsx's `aligned` check depends on;
//  3. geometry WITHOUT notes is byte-identical to today (staging/resolve pass
//     no notes, which is what makes them provably unaffected).
import { describe, expect, test } from "bun:test";
import { createHunkDiffFilesFromPatch } from "../../opentui";
import { toInternalDiffFile } from "../../opentui/model";
import { resolveTheme } from "../themes";
import { measureDiffSectionGeometry } from "./diffSectionGeometry";
import { noteCardLines } from "./noteCard";
import { buildSplitRows, buildStackRows, type DiffRow, type InlineNote } from "./pierre";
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

describe("card insertion — split", () => {
  test("a card follows its NEW-side split row and is stamped split", () => {
    const rows = buildSplitRows(FILE, null, THEME, [note(1, 4, "off-by-one")]);
    const at = rows.findIndex((row) => row.type === "note");
    expect(at).toBeGreaterThan(0);
    const card = rows[at]!;
    if (card.type !== "note") {
      throw new Error("expected a note row");
    }
    // Stamped by the builder, because neither the measurer nor the renderer
    // receives `layout` — the row is the only carrier.
    expect(card.layout).toBe("split");
    const anchor = rows[at - 1]!;
    if (anchor.type !== "split-line") {
      throw new Error("expected the card to follow a split row");
    }
    // The NEW side, never the old: `right`, matching hunk's own anchor rule.
    expect(anchor.right.lineNumber).toBe(4);
  });

  test("a deletion-only split row anchors nothing", () => {
    // FILE pairs every deletion with an addition, so it has no unpaired one.
    // This needs a patch that deletes without replacing: those rows carry
    // `right: { kind: "empty" }` with no lineNumber, and an OLD-side number
    // must never pull a card onto them.
    const dropped = fileFromPatch(
      [
        "diff --git a/d.ts b/d.ts",
        "--- a/d.ts",
        "+++ b/d.ts",
        "@@ -1,4 +1,2 @@",
        " keep1",
        "-gone1",
        "-gone2",
        " keep2",
        "",
      ].join("\n"),
    );
    const bare = buildSplitRows(dropped, null, THEME, []);
    const unpaired = bare.filter(
      (row) => row.type === "split-line" && row.right.lineNumber === undefined,
    );
    expect(unpaired.length).toBeGreaterThan(0);

    // Old side: keep1=1, gone1=2, gone2=3, keep2=4. New side: keep1=1, keep2=2.
    // So line 2 is "keep2" on the NEW side and "gone1" on the old. Anchoring
    // through `left` instead of `right` would put this card on the deleted row
    // — the swap this asserts against.
    const rows = buildSplitRows(dropped, null, THEME, [note(1, 2, "on keep2")]);
    const at = rows.findIndex((row) => row.type === "note");
    expect(at).toBeGreaterThan(0);
    const anchor = rows[at - 1]!;
    if (anchor.type !== "split-line") {
      throw new Error("expected the card to follow a split row");
    }
    expect(anchor.right.lineNumber).toBe(2);
    expect(anchor.right.kind).not.toBe("empty");
    expect(anchor.left.spans.map((span) => span.text).join("")).toContain("keep2");

    // And no card ever follows a row with no new side, for ANY anchor line.
    for (const line of [1, 2, 3, 4, 99]) {
      const placed = buildSplitRows(dropped, null, THEME, [note(1, line, "x")]);
      placed.forEach((row, index) => {
        if (row.type !== "note") {
          return;
        }
        const previous = placed[index - 1];
        expect(previous?.type === "split-line" && previous.right.lineNumber !== undefined).toBe(
          true,
        );
      });
    }
  });

  test("two notes on one line render two cards in append order", () => {
    const rows = buildSplitRows(FILE, null, THEME, [note(1, 4, "first"), note(2, 4, "second")]);
    const cards = rows.filter((row) => row.type === "note");
    expect(cards.map((card) => (card.type === "note" ? card.noteId : -1))).toEqual([1, 2]);
    // Distinct keys, or React collapses them into one row.
    expect(new Set(cards.map((card) => card.key)).size).toBe(2);
  });

  test("no notes leaves the split stream byte-identical", () => {
    expect(buildSplitRows(FILE, null, THEME, [])).toEqual(buildSplitRows(FILE, null, THEME));
  });
});

describe("geometry alignment", () => {
  const NOTES = [note(1, 1, "a comment long enough to wrap at a narrow width"), note(2, 4, "b")];

  // SPLIT too: buildBaseRows feeds buildSplitRows, and dropping notes there is
  // exactly the desync this block exists to catch — rowBounds and the rendered
  // array stop matching and windowing silently switches off.
  for (const width of [40, 80, 84, 120]) {
    test(`rowBounds align 1:1 with buildSplitRows (@ ${width})`, () => {
      const rows = buildSplitRows(FILE, null, THEME, NOTES);
      const geometry = measureDiffSectionGeometry(
        FILE,
        "split",
        true,
        THEME,
        width,
        true,
        false,
        undefined,
        undefined,
        undefined,
        NOTES,
      );
      expect(rows.some((row) => row.type === "note")).toBe(true);
      expect(geometry.rowBounds).toHaveLength(rows.length);
      expect(geometry.plannedRows.map((planned) => planned.row.key)).toEqual(
        rows.map((row) => row.key),
      );
    });
  }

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
    layout: "stack",
  } satisfies DiffRow;

  // BOTH layouts: a split card docks to one pane, so it wraps to a different
  // height at the same terminal width. Measuring it as if it spanned the width
  // would misplace every row below it.
  // 84 and 100 are load-bearing: docking needs width >= NOTE_CARD_DOCK_MIN_WIDTH,
  // so at 12/24/40/80 split IS stack, and at 200 the body fits on one line in
  // both. Without a docking width this whole loop is ten duplicate tests.
  for (const layout of ["stack", "split"] as const) {
    for (const width of [12, 24, 40, 80, 84, 100, 200]) {
      for (const wrapLines of [true, false]) {
        test(`height equals noteCardLines().length (${layout}, width ${width}, wrap ${wrapLines})`, () => {
          const card = { ...CARD, layout } satisfies DiffRow;
          expect(measureRenderedRowHeight(card, width, 3, true, true, wrapLines, THEME)).toBe(
            noteCardLines(card.label, card.body, width, layout).length,
          );
        });
      }
    }
  }

  test("the layouts agree at every width — so the loop above is deliberately a duplicate", () => {
    // This used to assert the opposite: a docked card wrapped against ONE PANE
    // and was taller than the same card spanning the terminal. Docking is gone
    // (noteCardLayout), so the parameterization above now runs each assertion
    // twice on purpose. `layout` is still on the row, so a card that docks again
    // breaks THIS test first — which is the signal that the loop has teeth
    // again rather than a suite that quietly went vacuous.
    const stack = { ...CARD, layout: "stack" } satisfies DiffRow;
    const split = { ...CARD, layout: "split" } satisfies DiffRow;
    const measure = (row: DiffRow, width: number) =>
      measureRenderedRowHeight(row, width, 3, true, true, true, THEME);
    for (const width of [80, 84, 100, 140]) {
      expect(measure(split, width)).toBe(measure(stack, width));
    }
  });

  test("a card wraps even with wrapping off — a comment is prose, not code", () => {
    expect(measureRenderedRowHeight(CARD, 30, 3, true, true, false, THEME)).toBeGreaterThan(1);
  });
});
