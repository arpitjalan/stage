// STAGE: stage-authored tests for the file-view presentation styles.
import { describe, expect, test } from "bun:test";
import { createHunkDiffFilesFromPatch } from "../../opentui";
import { toInternalDiffFile } from "../../opentui/model";
import { resolveTheme } from "../themes";
import { measureDiffSectionGeometry } from "./diffSectionGeometry";
import { buildStackRows, type DiffRow } from "./pierre";
import { stackGutterText } from "./rowStyle";

const THEME = resolveTheme("github-dark-default", null);

function fileFromPatch(patch: string) {
  const [file] = createHunkDiffFilesFromPatch(patch, "test");
  return toInternalDiffFile(file!);
}

/** ctx/add/del sketch of stack-line rows: "ctx", "add:hint", "del". */
function sketch(rows: DiffRow[]) {
  return rows
    .filter((row) => row.type === "stack-line")
    .map((row) => {
      const kind = row.cell.kind;
      const hint = row.cell.hint ? `:${row.cell.hint}` : "";
      return `${kind}${hint}`;
    });
}

const PATCH = [
  "diff --git a/f.ts b/f.ts",
  "--- a/f.ts",
  "+++ b/f.ts",
  "@@ -1,7 +1,6 @@",
  " keep1",
  "-old1",
  "-old2",
  "+new1",
  " keep2",
  "-gone",
  " keep3",
  "+fresh",
  " keep4",
  "",
].join("\n");

describe("hints transform", () => {
  test("pairs deletions with additions (modified), wedges unpaired deletions, marks pure adds", () => {
    const file = fileFromPatch(PATCH);
    const rows = buildStackRows(file, null, THEME, "hints");
    // old1/old2 dropped; new1 pairs with old1 → modified; old2 unpaired →
    // wedge on keep2; gone unpaired → wedge on keep3; fresh pure → added.
    expect(sketch(rows)).toEqual([
      "context",
      "addition:modified",
      "context:deleted-above",
      "context:deleted-above",
      "addition:added",
      "context",
    ]);
    // Every cell carries the single gutter, and hint signs replace +/-.
    const stackCells = rows.flatMap((row) => (row.type === "stack-line" ? [row.cell] : []));
    expect(stackCells.every((cell) => cell.singleGutter === "new")).toBe(true);
    expect(stackCells[1]!.sign).toBe("▎");
    expect(stackCells[2]!.sign).toBe("◂");
  });

  test("deletions at EOF wedge the last surviving line", () => {
    const patch = [
      "diff --git a/f.ts b/f.ts",
      "--- a/f.ts",
      "+++ b/f.ts",
      "@@ -1,2 +1,1 @@",
      " keep",
      "-tail",
      "",
    ].join("\n");
    const rows = buildStackRows(fileFromPatch(patch), null, THEME, "hints");
    expect(sketch(rows)).toEqual(["context:deleted-above"]);
  });

  test("inplace keeps every row, single gutter stamped", () => {
    const file = fileFromPatch(PATCH);
    const rows = buildStackRows(file, null, THEME, "inplace");
    expect(sketch(rows)).toEqual(sketch(buildStackRows(file, null, THEME)));
    const cells = rows.flatMap((row) => (row.type === "stack-line" ? [row.cell] : []));
    expect(cells.every((cell) => cell.singleGutter === "new")).toBe(true);
  });
});

describe("single gutter text", () => {
  test("new-side number only; number-less rows get a blank cell", () => {
    const file = fileFromPatch(PATCH);
    const rows = buildStackRows(file, null, THEME, "inplace");
    const cells = rows.flatMap((row) => (row.type === "stack-line" ? [row.cell] : []));
    const context = cells.find((cell) => cell.kind === "context")!;
    const deletion = cells.find((cell) => cell.kind === "deletion")!;
    expect(stackGutterText(context, 2, true)).toBe(` 1  `);
    expect(stackGutterText(deletion, 2, true)).toBe(`   -`);
  });
});

describe("geometry agreement", () => {
  test("hints geometry measures the TRANSFORMED rows (fewer than the diff's)", () => {
    const file = fileFromPatch(PATCH);
    const plain = measureDiffSectionGeometry(file, "stack", false, THEME, 80, true, false);
    const hints = measureDiffSectionGeometry(
      file,
      "stack",
      false,
      THEME,
      80,
      true,
      false,
      undefined,
      undefined,
      "hints",
    );
    // 9 diff rows vs 6 hint rows — and the cache must key on the style
    // (identical inputs otherwise).
    expect(plain.bodyHeight).toBe(9);
    expect(hints.bodyHeight).toBe(6);
    expect(hints.plannedRows.length).toBeLessThan(plain.plannedRows.length);
  });
});
