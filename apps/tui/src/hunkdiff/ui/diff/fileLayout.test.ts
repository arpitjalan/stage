// STAGE: stage-authored tests for the per-file layout rule — a created or
// deleted file has no counterpart column, so it stacks inside a split stream
// and takes the single gutter of the side it actually has.
import { describe, expect, test } from "bun:test";
import { createHunkDiffFilesFromPatch } from "../../opentui";
import { toInternalDiffFile } from "../../opentui/model";
import { measureDiffSectionGeometry } from "./diffSectionGeometry";
import { oneSidedFileSide, resolveFileLayout } from "./fileLayout";
import { buildStackRows } from "./pierre";
import { stackGutterText } from "./rowStyle";
import { resolveTheme } from "../themes";

const THEME = resolveTheme("github-dark-default", null);
const WIDTH = 120;

function fileFromPatch(patch: string) {
  const [file] = createHunkDiffFilesFromPatch(patch, "test");
  return toInternalDiffFile(file!);
}

const ADDED = fileFromPatch(
  [
    "diff --git a/new.ts b/new.ts",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/new.ts",
    "@@ -0,0 +1,2 @@",
    "+alpha",
    "+bravo",
    "",
  ].join("\n"),
);

const DELETED = fileFromPatch(
  [
    "diff --git a/gone.ts b/gone.ts",
    "deleted file mode 100644",
    "--- a/gone.ts",
    "+++ /dev/null",
    "@@ -1,2 +0,0 @@",
    "-alpha",
    "-bravo",
    "",
  ].join("\n"),
);

const MODIFIED = fileFromPatch(
  [
    "diff --git a/mod.ts b/mod.ts",
    "--- a/mod.ts",
    "+++ b/mod.ts",
    "@@ -1,3 +1,3 @@",
    " keep",
    "-old",
    "+new",
    " tail",
    "",
  ].join("\n"),
);

/** A modification whose only hunk is a run of deletions (`git diff -U0`): the
 *  right column is empty, but the FILE still has both sides. */
const DELETION_HUNK = fileFromPatch(
  [
    "diff --git a/mod.ts b/mod.ts",
    "--- a/mod.ts",
    "+++ b/mod.ts",
    "@@ -1,2 +0,0 @@",
    "-alpha",
    "-bravo",
    "",
  ].join("\n"),
);

describe("resolveFileLayout", () => {
  test("a created or deleted file stacks inside a split stream", () => {
    expect(resolveFileLayout(ADDED, "split")).toBe("stack");
    expect(resolveFileLayout(DELETED, "split")).toBe("stack");
  });

  test("a two-sided file keeps the stream's layout", () => {
    expect(resolveFileLayout(MODIFIED, "split")).toBe("split");
    // Status, not line counts: this file's diff has no additions at all, but
    // its context lines still populate both columns everywhere else.
    expect(resolveFileLayout(DELETION_HUNK, "split")).toBe("split");
  });

  test("stack stays stack, and the rule is idempotent", () => {
    for (const file of [ADDED, DELETED, MODIFIED]) {
      expect(resolveFileLayout(file, "stack")).toBe("stack");
      expect(resolveFileLayout(file, resolveFileLayout(file, "split"))).toBe(
        resolveFileLayout(file, "split"),
      );
    }
  });

  test("oneSidedFileSide names the side the file has, or nothing", () => {
    expect(oneSidedFileSide(ADDED)).toBe("new");
    expect(oneSidedFileSide(DELETED)).toBe("old");
    expect(oneSidedFileSide(MODIFIED)).toBeUndefined();
    expect(oneSidedFileSide(DELETION_HUNK)).toBeUndefined();
  });

  // There is deliberately no auto/explicit distinction to test HERE: the shell
  // resolves "auto" before calling (App.tsx's diffLayout), so a hand-picked
  // split arrives as the same input as a width-derived one. That a SETTING of
  // "split" still collapses is a claim about the app, and is asserted where it
  // is real — test/oneSidedDiff.test.tsx cycles the setting by hand at a width
  // auto would have stacked.
});

describe("one-sided gutters", () => {
  function stackCells(file: typeof ADDED) {
    return buildStackRows(file, null, THEME).flatMap((row) =>
      row.type === "stack-line" ? [row.cell] : [],
    );
  }

  test("a created file's gutter carries its new numbers", () => {
    const cells = stackCells(ADDED);
    expect(cells.every((cell) => cell.singleGutter === "new")).toBe(true);
    expect(stackGutterText(cells[0]!, 2, true)).toBe(" 1 +");
  });

  test("a deleted file's gutter carries its OLD numbers, not a column of blanks", () => {
    const cells = stackCells(DELETED);
    expect(cells.every((cell) => cell.singleGutter === "old")).toBe(true);
    // The new-side variant would render "   -" for every row in the file.
    expect(stackGutterText(cells[0]!, 2, true)).toBe(" 1 -");
    expect(stackGutterText(cells[1]!, 2, true)).toBe(" 2 -");
  });

  test("a deleted file keeps its OLD gutter through a file view too", () => {
    // mainContent FORCES the in-place file view when the deletion is the whole
    // content, so the file view's own new-side rule would meet exactly the file
    // that has no new side — and print blanks for every row.
    const viewed = buildStackRows(DELETED, null, THEME, "inplace").flatMap((row) =>
      row.type === "stack-line" ? [row.cell] : [],
    );
    expect(viewed.every((cell) => cell.singleGutter === "old")).toBe(true);
    expect(stackGutterText(viewed[0]!, 2, true)).toBe(" 1 -");
    // A two-sided file's file view is untouched: its own numbers, new side.
    const modified = buildStackRows(MODIFIED, null, THEME, "inplace").flatMap((row) =>
      row.type === "stack-line" ? [row.cell] : [],
    );
    expect(modified.every((cell) => cell.singleGutter === "new")).toBe(true);
  });

  test("a two-sided file keeps both number columns", () => {
    const cells = stackCells(MODIFIED);
    expect(cells.every((cell) => cell.singleGutter === undefined)).toBe(true);
    expect(stackGutterText(cells[0]!, 2, true)).toBe(" 1  1  ");
  });
});

describe("geometry follows the file, not the stream", () => {
  const measure = (file: typeof ADDED, layout: "split" | "stack") =>
    measureDiffSectionGeometry(file, layout, true, THEME, WIDTH, true, false);

  test("a one-sided file measures identically under either stream layout", () => {
    for (const file of [ADDED, DELETED]) {
      const split = measure(file, "split");
      expect(split.rowBounds).toEqual(measure(file, "stack").rowBounds);
      expect(split.plannedRows.every((planned) => planned.row.type !== "split-line")).toBe(true);
    }
  });

  test("a two-sided file still splits, and its rows pair up", () => {
    const split = measure(MODIFIED, "split");
    expect(split.plannedRows.some((planned) => planned.row.type === "split-line")).toBe(true);
    // Pairing is the whole difference: one row for the old/new pair in split,
    // two rows for the same change in stack.
    expect(split.rowBounds.length).toBeLessThan(measure(MODIFIED, "stack").rowBounds.length);
  });
});
