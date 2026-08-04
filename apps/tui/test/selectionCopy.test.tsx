/**
 * Mouse drag-select → clipboard: the renderer's native selection ends in one
 * "selection" event on mouse-up; stage copies it (OSC 52) and notices. The
 * highlight is left standing, plain clicks stay silent, and a drag-END is
 * not a click — releasing over a panel row or a modal backdrop must not
 * trigger their click actions.
 */

import { afterEach, expect, test } from "bun:test";
import { newDiffViewBudget, fileContentToDiffFiles, patchToDiffFiles } from "../src/core/diffs";
import { resolveTheme } from "../src/hunkdiff/opentui";
import {
  resolveSplitCellGeometry,
  resolveSplitPaneWidths,
} from "../src/hunkdiff/ui/diff/codeColumns";
import {
  diffSelectionText,
  mainSelectionCopyText,
  paintedSelectionText,
  selectGeometry,
  type SelectTarget,
} from "../src/ui/lib/mainSelectView";
import { descendsFrom } from "../src/ui/lib/mouseDrag";
import { createFixtureRepo, launchApp, seedBasicRepo, type AppHarness } from "./harness";

let harness: AppHarness | null = null;

afterEach(async () => {
  await harness?.dispose();
  harness = null;
});

/** A committed clean file so the explorer file view has stable content. */
function seedContentRepo() {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  const lines = Array.from({ length: 30 }, (_, i) => `line ${String(i + 1).padStart(2, "0")}`);
  repo.write("zz.txt", lines.join("\n") + "\n");
  repo.git("add zz.txt");
  repo.git('commit -m "add zz"');
  return repo;
}

async function openFileView(app: AppHarness) {
  await app.waitForText("[2] Files");
  await app.press("E");
  await app.waitForText("▸  src/");
  await app.press(">");
  await app.waitForText("zz.txt (file)");
  await app.waitForText("line 01");
}

test("a multi-row drag copies and notices the line count", async () => {
  const repo = seedContentRepo();
  harness = await launchApp(repo, { width: 170 });
  await openFileView(harness);

  const at = harness.locateText("line 01");
  await harness.setup.mockMouse.drag(at.x, at.y, at.x + 4, at.y + 2);
  await harness.waitForText("copied 3 lines");
});

test("a within-line drag copies one line; a plain click stays silent", async () => {
  const repo = seedContentRepo();
  harness = await launchApp(repo, { width: 170 });
  await openFileView(harness);

  const at = harness.locateText("line 02");
  await harness.setup.mockMouse.drag(at.x, at.y, at.x + 3, at.y);
  await harness.waitForText("copied 1 line");

  // A plain click is a zero-width selection: no copy. The standing notice
  // must be a DIFFERENT count than a buggy click would produce, or this
  // assertion proves nothing (review-caught) — so re-drag 3 lines first.
  await harness.setup.mockMouse.drag(at.x, at.y, at.x + 3, at.y + 2);
  await harness.waitForText("copied 3 lines");
  await harness.click(at.x, at.y + 6);
  expect(harness.screen()).toContain("copied 3 lines");
});

test("a fast flick — one motion event across many rows — copies every row", async () => {
  const repo = seedContentRepo();
  harness = await launchApp(repo, { width: 170 });
  await openFileView(harness);

  // A real terminal can jump several rows in a single motion event; the
  // renderer's container walk climbs one level per event and under-selects
  // without the selectionClimb patch (PTY-caught: 3 sparse events selected
  // only the anchor row).
  const at = harness.locateText("line 01");
  const mouse = harness.setup.mockMouse;
  await mouse.emitMouseEvent("down", at.x, at.y, 0, {});
  await mouse.emitMouseEvent("drag", at.x + 5, at.y + 8, 0, {});
  await mouse.emitMouseEvent("up", at.x + 5, at.y + 8, 0, {});
  await harness.waitForText("copied 9 lines");
});

test("releasing a drag over a sidebar row does not retarget the panel", async () => {
  const repo = seedContentRepo();
  harness = await launchApp(repo, { width: 170 });
  await openFileView(harness);

  // Drag from main-pane content and RELEASE on the explorer's first row
  // (a dir row — a click there would toggle/select it).
  const from = harness.locateText("line 03");
  const row = harness.locateText("▸  src/");
  const before = harness.screen();
  await harness.setup.mockMouse.drag(from.x, from.y, row.x + 2, row.y);
  await harness.waitForText("copied");
  // The explorer selection/expansion is unchanged: src/ still collapsed.
  expect(harness.screen()).toContain("▸  src/");
  expect(harness.screen().includes("▾  src/")).toBe(false);
  expect(before).toContain("▸  src/");
});

test("keyboard selection in the commit textarea survives the climb patch", async () => {
  const repo = seedContentRepo();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");
  repo.write("src/app.ts", "const alpha = 3;\n");
  await harness.waitForText("src/app.ts");
  await harness.press(" "); // stage it
  await harness.waitForText("1 staged");
  await harness.press("c");
  await harness.waitForText("Commit 1 staged file");

  // The climb patch wraps the renderer's updateSelection process-wide;
  // keyboard (shift+arrow) selection in the textarea rides the same method
  // and must keep working — and must never emit a copy notice (only mouse
  // drags finish through finishSelection).
  await harness.type("abc");
  await harness.press("ARROW_LEFT", { shift: true });
  await harness.press("ARROW_LEFT", { shift: true });
  await harness.type("XY");
  const frame = harness.screen();
  expect(frame).toContain("aXY");
  expect(frame).not.toContain("copied");
});

test("a commit-view drag still copies via the painted fallback", async () => {
  const repo = seedContentRepo();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");
  await harness.press("4");
  await harness.waitForText("add zz");
  await harness.press("0");
  await harness.waitForText("Author:");

  // Commit views are outside the clean resolver's file-view scope — the
  // painted fallback must still copy (and notice).
  const at = harness.locateText("Author:");
  await harness.setup.mockMouse.drag(at.x, at.y, at.x + 6, at.y + 1);
  await harness.waitForText("copied 2 lines");
});

// CI gap, stated deliberately: pane CONFINEMENT and the resolver's
// OWNERSHIP claim only fully engage under real auto-scroll, which the
// mock-mouse pipeline cannot drive (no auto-scroll timer). Both are
// PTY-verified (payload decodes + confinement screenshots); here the
// ancestry predicate is unit-pinned and the clamp math below covers the
// coordinate paths ownership feeds into.

test("descendsFrom walks parent chains (the selection ownership predicate)", () => {
  const pane = {};
  const row = { parent: { parent: pane } };
  const foreign = { parent: { parent: {} } };
  expect(descendsFrom(row, pane)).toBe(true);
  expect(descendsFrom(foreign, pane)).toBe(false);
  expect(descendsFrom(undefined, pane)).toBe(false);
});

// ── unit: the clean re-render maps painted cells to exact code text ──

const CLEAN_THEME = resolveTheme("github-dark-default", null);
const CLEAN_WIDTH = 80;
/** digits(1) + singleGutter(4) + rail(1): where code starts on screen. */
const CODE_X = 6;

function cleanFixture(text: string, wrap = false, contentWidth = CLEAN_WIDTH) {
  const file = fileContentToDiffFiles("t.ts", text, newDiffViewBudget())[0]!;
  const target: SelectTarget = { file, fileViewStyle: "hints", offsetRows: 0 };
  const geometry = selectGeometry(file, CLEAN_THEME, contentWidth, wrap, "hints", undefined);
  const pane = { x: 0, y: 0, width: contentWidth, height: 40, scrollTop: 0 };
  const clean = (anchor: { x: number; y: number }, focus: { x: number; y: number }) =>
    paintedSelectionText(geometry, target, pane, anchor, focus, contentWidth, wrap, CLEAN_THEME);
  return { geometry, clean };
}

test("clean copy: multi-row = anchor-partial, whole interior, release-partial", () => {
  const { clean } = cleanFixture("alpha\n\n\tindented\nomega\n");
  // Anchor mid-"alpha" (code col 2), release at col 4 of the indented row:
  // top partial to EOL, blank line whole, bottom [0..4) — the exact painted
  // extent (native last row is PARTIAL to the release column; review-
  // verified). Tab renders as stage's two spaces.
  expect(clean({ x: CODE_X + 2, y: 0 }, { x: CODE_X + 4, y: 2 })).toBe("pha\n\n  in");
});

test("clean copy: upward drags normalize to the same range", () => {
  const { clean } = cleanFixture("alpha\n\n\tindented\nomega\n");
  expect(clean({ x: CODE_X + 4, y: 2 }, { x: CODE_X + 2, y: 0 })).toBe("pha\n\n  in");
});

test("clean copy: same-row selection is [press, release) like the paint", () => {
  const { clean } = cleanFixture("alpha\n\n\tindented\nomega\n");
  // Native paints N characters for N columns dragged — exclusive of the
  // release cell (review-verified against the native extent).
  expect(clean({ x: CODE_X + 1, y: 0 }, { x: CODE_X + 3, y: 0 })).toBe("lp");
});

test("clean copy: gutter presses clamp to code start; releases past the end take the last row whole", () => {
  const { clean } = cleanFixture("alpha\n\n\tindented\nomega\n");
  // Anchor inside the line-number gutter → line start; release far below
  // the content → no release column exists → whole last row.
  expect(clean({ x: 2, y: 0 }, { x: 10, y: 30 })).toBe("alpha\n\n  indented\nomega");
});

test("clean copy: a scrolled pane maps rows through scrollTop", () => {
  const lines = Array.from({ length: 20 }, (_, i) => `row${String(i + 1).padStart(2, "0")}`);
  const file = fileContentToDiffFiles("t.ts", lines.join("\n") + "\n", newDiffViewBudget())[0]!;
  const target: SelectTarget = { file, fileViewStyle: "hints", offsetRows: 0 };
  const geometry = selectGeometry(file, CLEAN_THEME, CLEAN_WIDTH, false, "hints", undefined);
  const pane = { x: 0, y: 0, width: CLEAN_WIDTH, height: 10, scrollTop: 5 };
  // Two-digit line numbers: code starts at rail(1) + gutter(2+4) = 7.
  const codeX = 7;
  // Screen y=0 with scrollTop 5 is body row 5 → "row06"; drag two rows.
  const text = paintedSelectionText(
    geometry,
    target,
    pane,
    { x: codeX, y: 0 },
    { x: codeX + 3, y: 1 },
    CLEAN_WIDTH,
    false,
    CLEAN_THEME,
  );
  expect(text).toBe("row06\nrow");
});

test("clean copy: a drag STARTING on a review card yields code, not the card", () => {
  const file = fileContentToDiffFiles("t.ts", "alpha\nbravo\nomega\n", newDiffViewBudget())[0]!;
  const target: SelectTarget = { file, fileViewStyle: "hints", offsetRows: 0 };
  // A card under line 1, so body rows are: alpha, card, bravo, omega.
  const notes = new Map([[file.id, [{ id: 1, line: 1, label: "1", body: "off-by-one" }] as const]]);
  const geometry = selectGeometry(file, CLEAN_THEME, CLEAN_WIDTH, false, "hints", notes);
  const pane = { x: 0, y: 0, width: CLEAN_WIDTH, height: 40, scrollTop: 0 };
  const clean = (anchor: { x: number; y: number }, focus: { x: number; y: number }) =>
    paintedSelectionText(geometry, target, pane, anchor, focus, CLEAN_WIDTH, false, CLEAN_THEME);

  // The hunk header is planned at height 0, so the card is planned row 2 and
  // VISUAL body row 1.
  expect(geometry.plannedRows[2]!.row.type).toBe("note");
  // Pressing ON the card and releasing two rows down: the top endpoint
  // advances to the next CODE row rather than bailing to the painted cells,
  // which would have copied the ▎ rail and "off-by-one".
  const text = clean({ x: CODE_X + 2, y: 1 }, { x: CODE_X + 3, y: 3 });
  expect(text).toBe("bravo\nome");
  expect(text).not.toContain("off-by-one");
  expect(text).not.toContain("▎");

  // A drag wholly inside the card copies nothing rather than its own text.
  expect(clean({ x: CODE_X, y: 1 }, { x: CODE_X + 4, y: 1 })).toBe("");
});

test("clean copy: a wandering focus clamps instead of bailing", () => {
  const { clean } = cleanFixture("alpha\nomega\n");
  // Below the pane (footer) → boundary-complete far row…
  expect(clean({ x: CODE_X + 2, y: 0 }, { x: CODE_X, y: 200 })).toBe("pha\nomega");
  // …left of the pane (sidebar) with y inside → column clamps to the line
  // start of the release row.
  expect(clean({ x: CODE_X + 2, y: 0 }, { x: -30, y: 1 })).toBe("pha\n");
  // …and right of the pane → past every column (full line).
  expect(clean({ x: CODE_X + 1, y: 0 }, { x: 500, y: 0 })).toBe("lpha");
});

test("clean copy: the content-tracked anchor resolves through the release scrollTop", () => {
  const lines = Array.from({ length: 30 }, (_, i) => `row${String(i + 1).padStart(2, "0")}`);
  const file = fileContentToDiffFiles("t.ts", lines.join("\n") + "\n", newDiffViewBudget())[0]!;
  const target: SelectTarget = { file, fileViewStyle: "hints", offsetRows: 0 };
  const geometry = selectGeometry(file, CLEAN_THEME, CLEAN_WIDTH, false, "hints", undefined);
  const codeX = 7; // two-digit gutter
  // Auto-scroll down: the native selection moved the anchor WITH its
  // content, so it now sits ABOVE the pane (negative y, PTY-observed).
  // anchor y=-8 with scrollTop 10 = body row 2 → row03; the copy spans the
  // full pressed-to-released range, including rows scrolled off screen.
  const pane = { x: 0, y: 0, width: CLEAN_WIDTH, height: 10, scrollTop: 10 };
  const text = paintedSelectionText(
    geometry,
    target,
    pane,
    { x: codeX + 2, y: -8 },
    { x: codeX + 3, y: 2 },
    CLEAN_WIDTH,
    false,
    CLEAN_THEME,
  );
  expect(text).toBe(
    [
      "w03",
      "row04",
      "row05",
      "row06",
      "row07",
      "row08",
      "row09",
      "row10",
      "row11",
      "row12",
      "row",
    ].join("\n"),
  );
});

test("clean copy: wrapped sub-rows map columns into the logical line", () => {
  // Code width = 20 - rail(1) - gutter(5) = 14: "abcdefghijklmnopqrst"
  // wraps as "abcdefghijklmn" + "opqrst" (heights 2).
  const { clean } = cleanFixture("abcdefghijklmnopqrst\nomega\n", true, 20);
  // Same logical row, anchor on sub-row 0 col 2, release on sub-row 1
  // col 1: offsets [2, 14+1) — exclusive of the release cell.
  expect(clean({ x: CODE_X + 2, y: 0 }, { x: CODE_X + 1, y: 1 })).toBe("cdefghijklmno");
  // Multi-row from sub-row 1 (offset 14+2) to col 2 of the next line.
  expect(clean({ x: CODE_X + 2, y: 1 }, { x: CODE_X + 2, y: 2 })).toBe("qrst\nom");
});

test("releasing a drag over the modal backdrop keeps the modal open", async () => {
  const repo = seedContentRepo();
  harness = await launchApp(repo, { width: 170 });
  await openFileView(harness);

  await harness.press("?");
  await harness.waitForText("keyboard reference");
  // Drag from modal text out past the frame onto the backdrop, release.
  const inside = harness.locateText("keyboard reference");
  await harness.setup.mockMouse.drag(inside.x, inside.y, 2, 2);
  // The modal survived (click-to-dismiss must ignore drag-ends)…
  expect(harness.screen()).toContain("keyboard reference");
  // …and a real click on the backdrop still dismisses.
  await harness.click(2, 2);
  await harness.waitForGone("keyboard reference");
});

// ── unit: diff views copy patch-style (signs kept, line numbers gone) ──

function diffPatch(path: string) {
  return (
    `diff --git a/${path} b/${path}\n` +
    `--- a/${path}\n` +
    `+++ b/${path}\n` +
    `@@ -1,2 +1,2 @@\n` +
    ` context1\n` +
    `-removed line\n` +
    `+added line\n`
  );
}
/** Diff gutter: rail(1) + digits(1)*2+5 = code starts at x 8. */
const DIFF_CODE_X = 8;
const DIFF_PANE = { x: 0, y: 0, width: CLEAN_WIDTH, height: 40, scrollTop: 0 };

test("diff copy: signs stay, numbers go; release column honored", () => {
  const file = patchToDiffFiles(diffPatch("a.ts"), "t", null)[0]!;
  const content = { kind: "diff", sections: [{ files: [file] }] };
  // header row 0; body rows 1..4 (@@, ctx, del, add).
  const text = diffSelectionText(
    content,
    DIFF_PANE,
    { x: DIFF_CODE_X, y: 2 },
    { x: DIFF_CODE_X + 3, y: 4 },
    CLEAN_WIDTH,
    false,
    CLEAN_THEME,
    undefined,
  );
  expect(text).toBe(" context1\n-removed line\n+add");
});

test("diff copy: a drag from the hunk header includes the @@ line", () => {
  const file = patchToDiffFiles(diffPatch("a.ts"), "t", null)[0]!;
  const content = { kind: "diff", sections: [{ files: [file] }] };
  const text = diffSelectionText(
    content,
    DIFF_PANE,
    { x: DIFF_CODE_X, y: 1 },
    { x: DIFF_CODE_X + 500, y: 2 },
    CLEAN_WIDTH,
    false,
    CLEAN_THEME,
    undefined,
  );
  expect(text).toBe("@@ -1,2 +1,2 @@\n context1");
});

test("diff copy: cross-file drags include the crossed file header", () => {
  const f1 = patchToDiffFiles(diffPatch("a.ts"), "t1", null)[0]!;
  const f2 = patchToDiffFiles(diffPatch("b.ts"), "t2", null)[0]!;
  const content = { kind: "diff", sections: [{ files: [f1, f2] }] };
  // f1 header 0, body 1..4; separator 5; f2 header 6, body 7..10.
  const text = diffSelectionText(
    content,
    DIFF_PANE,
    { x: DIFF_CODE_X, y: 4 },
    { x: DIFF_CODE_X + 500, y: 8 },
    CLEAN_WIDTH,
    false,
    CLEAN_THEME,
    undefined,
  );
  expect(text).toBe("+added line\nb.ts\n@@ -1,2 +1,2 @@\n context1");
});

test("diff copy: section labels crossed by the drag are included", () => {
  const f1 = patchToDiffFiles(diffPatch("a.ts"), "t1", null)[0]!;
  const f2 = patchToDiffFiles(diffPatch("b.ts"), "t2", null)[0]!;
  const content = {
    kind: "diff",
    sections: [
      { label: "Unstaged", files: [f1] },
      { label: "Staged", files: [f2] },
    ],
  };
  // label 0, f1 header 1, body 2..5, label 6, f2 header 7, body 8..11.
  const text = diffSelectionText(
    content,
    DIFF_PANE,
    { x: DIFF_CODE_X, y: 5 },
    { x: DIFF_CODE_X + 500, y: 9 },
    CLEAN_WIDTH,
    false,
    CLEAN_THEME,
    undefined,
  );
  expect(text).toBe("+added line\nSTAGED\nb.ts\n@@ -1,2 +1,2 @@\n context1");
});

test("diff copy: commit views offset past the meta box; meta drags stay painted", () => {
  const file = patchToDiffFiles(diffPatch("a.ts"), "t", null)[0]!;
  const content = {
    kind: "commit",
    details: { body: "msg line" },
    files: [file],
  };
  // Meta: 4 + 1 body line + 1 = rows 0..5; header 6; body 7..10.
  const text = diffSelectionText(
    content,
    DIFF_PANE,
    { x: DIFF_CODE_X, y: 8 },
    { x: DIFF_CODE_X + 500, y: 9 },
    CLEAN_WIDTH,
    false,
    CLEAN_THEME,
    undefined,
  );
  expect(text).toBe(" context1\n-removed line");
  // A drag anchored in the meta text is not the map's to interpret.
  expect(
    diffSelectionText(
      content,
      DIFF_PANE,
      { x: DIFF_CODE_X, y: 2 },
      { x: DIFF_CODE_X, y: 3 },
      CLEAN_WIDTH,
      false,
      CLEAN_THEME,
      undefined,
    ),
  ).toBeNull();
});

test("diff copy: split copies ONE column as plain text, chosen by the drag", () => {
  const file = patchToDiffFiles(diffPatch("a.ts"), "t", null)[0]!;
  const content = { kind: "diff", sections: [{ files: [file] }] };
  // Split rows: 0 file header, 1 `@@`, 2 context, 3 the deletion PAIRED with
  // the addition. Code starts one rail + gutter into each pane.
  const { leftWidth, rightWidth } = resolveSplitPaneWidths(CLEAN_WIDTH);
  const digits = 1;
  const leftCode = 1 + resolveSplitCellGeometry(leftWidth, digits, true, 1).gutterWidth;
  const rightCode =
    leftWidth + 1 + resolveSplitCellGeometry(rightWidth, digits, true, 1).gutterWidth;
  const copy = (a: { x: number; y: number }, f: { x: number; y: number }) =>
    mainSelectionCopyText(
      content,
      "split",
      DIFF_PANE,
      a,
      f,
      CLEAN_WIDTH,
      false,
      CLEAN_THEME,
      undefined,
    );

  // Both endpoints inside the LEFT pane: the old column, plain — no signs, no
  // `@@` (decision 4), and the paired row contributes only its own side.
  expect(copy({ x: leftCode, y: 2 }, { x: leftWidth - 1, y: 3 })).toBe("context1\nremoved line");
  // Both inside the right pane: the new column, and the release column is
  // measured PANE-LOCALLY — an offset taken from the content's left edge would
  // land leftWidth characters past "add".
  expect(copy({ x: rightCode, y: 2 }, { x: rightCode + 3, y: 3 })).toBe("context1\nadd");
  // A drag that crosses the gutter copies the NEW side (decision 3): there is
  // no interleaved two-column clipboard format.
  expect(copy({ x: leftCode, y: 2 }, { x: rightCode + 500, y: 3 })).toBe("context1\nadded line");

  // A file view forces stack rendering, so split diffLayout is irrelevant.
  const fv = fileContentToDiffFiles("t.ts", "alpha\nomega\n", newDiffViewBudget())[0]!;
  const fvContent = { kind: "diff", fileView: "hints" as const, sections: [{ files: [fv] }] };
  expect(
    mainSelectionCopyText(
      fvContent,
      "split",
      { x: 0, y: 0, width: CLEAN_WIDTH, height: 40, scrollTop: 0 },
      { x: CODE_X, y: 0 },
      { x: CODE_X + 500, y: 0 },
      CLEAN_WIDTH,
      false,
      CLEAN_THEME,
      undefined,
    ),
  ).toBe("alpha");
});

test("diff copy: a one-sided file in a split pane copies patch-style", () => {
  // A created file renders STACKED inside a split pane (resolveFileLayout), so
  // there are no columns for the drag to choose between: it copies patch-style,
  // with the sign cell, and its offsets are measured from the content's own
  // left edge — a right-pane offset would land leftWidth characters past the
  // token, and a column slice would drop the signs.
  const created = patchToDiffFiles(
    "diff --git a/n.ts b/n.ts\nnew file mode 100644\n--- /dev/null\n+++ b/n.ts\n" +
      "@@ -0,0 +1,2 @@\n+alpha\n+bravo\n",
    "t1",
    null,
  )[0]!;
  const modified = patchToDiffFiles(diffPatch("a.ts"), "t2", null)[0]!;
  const content = { kind: "diff", sections: [{ files: [created, modified] }] };
  const copy = (a: { x: number; y: number }, f: { x: number; y: number }) =>
    mainSelectionCopyText(
      content,
      "split",
      DIFF_PANE,
      a,
      f,
      CLEAN_WIDTH,
      false,
      CLEAN_THEME,
      undefined,
    );

  // Created file: header 0, body 1..3 (@@, +alpha, +bravo). Its gutter is the
  // single one its one side needs, so code starts a narrower cell in.
  const singleCodeX = 1 + 1 + 4; // rail + digits(1) + singleGutter chrome
  expect(copy({ x: singleCodeX, y: 2 }, { x: singleCodeX + 500, y: 3 })).toBe("+alpha\n+bravo");

  // The modified file in the SAME stream keeps the column model: separator 4,
  // header 5, body 6..9 (@@, ctx, del+add paired).
  const { leftWidth } = resolveSplitPaneWidths(CLEAN_WIDTH);
  const leftCode = 1 + resolveSplitCellGeometry(leftWidth, 1, true, 1).gutterWidth;
  expect(copy({ x: leftCode, y: 7 }, { x: leftWidth - 1, y: 8 })).toBe("context1\nremoved line");

  // ONE drag across both shapes: the switch is per FILE inside the row loop, so
  // the created file contributes patch-style lines and the modified file the
  // column the drag chose — in a single clipboard payload.
  // The stacked file keeps its `@@` (patch style); the split file's column copy
  // drops chrome rows by design (decision 4), so only its file header survives.
  expect(copy({ x: singleCodeX, y: 2 }, { x: leftWidth - 1, y: 8 })).toBe(
    "+alpha\n+bravo\na.ts\ncontext1\nremoved line",
  );
});

test("diff copy: same-row drags are [press, release) in both directions", () => {
  const file = patchToDiffFiles(diffPatch("a.ts"), "t", null)[0]!;
  const content = { kind: "diff", sections: [{ files: [file] }] };
  const run = (a: { x: number; y: number }, f: { x: number; y: number }) =>
    diffSelectionText(content, DIFF_PANE, a, f, CLEAN_WIDTH, false, CLEAN_THEME, undefined);
  // " context1" — code cols [2,5) → "nte", sign dropped (mid-code start).
  expect(run({ x: DIFF_CODE_X + 2, y: 2 }, { x: DIFF_CODE_X + 5, y: 2 })).toBe("nte");
  // Leftward drag normalizes to the same range (review-caught: it copied
  // the whole row).
  expect(run({ x: DIFF_CODE_X + 5, y: 2 }, { x: DIFF_CODE_X + 2, y: 2 })).toBe("nte");
});

test("diff copy: upward multi-row drags trim both endpoint rows", () => {
  const file = patchToDiffFiles(diffPatch("a.ts"), "t", null)[0]!;
  const content = { kind: "diff", sections: [{ files: [file] }] };
  // Press mid-"+added line" (row 4, col 5), release mid-" context1"
  // (row 2, col 2): top trims from its column, bottom trims to its column
  // (review-caught: the identity-keyed version copied both rows whole).
  const text = diffSelectionText(
    content,
    DIFF_PANE,
    { x: DIFF_CODE_X + 5, y: 4 },
    { x: DIFF_CODE_X + 2, y: 2 },
    CLEAN_WIDTH,
    false,
    CLEAN_THEME,
    undefined,
  );
  expect(text).toBe("ntext1\n-removed line\n+added");
});

test("diff copy: a 0-hunk file (rename) in the span emits its header once", () => {
  const f1 = patchToDiffFiles(diffPatch("a.ts"), "t1", null)[0]!;
  const rename = patchToDiffFiles(
    "diff --git a/old.ts b/new.ts\nsimilarity index 100%\nrename from old.ts\nrename to new.ts\n",
    "t2",
    null,
  )[0]!;
  const f3 = patchToDiffFiles(diffPatch("c.ts"), "t3", null)[0]!;
  const content = { kind: "diff", sections: [{ files: [f1, rename, f3] }] };
  const text = diffSelectionText(
    content,
    DIFF_PANE,
    { x: DIFF_CODE_X, y: 1 },
    { x: DIFF_CODE_X + 500, y: 30 },
    CLEAN_WIDTH,
    false,
    CLEAN_THEME,
    undefined,
  );
  const headerCount = (text ?? "").split("\n").filter((l) => l.includes("new.ts")).length;
  expect(headerCount).toBe(1); // review-caught: the stale watermark doubled it
  expect(text).toContain("c.ts");
});

test("diff copy: a drag anchored on the first section label is interpretable", () => {
  const file = patchToDiffFiles(diffPatch("a.ts"), "t", null)[0]!;
  const content = { kind: "diff", sections: [{ label: "Unstaged", files: [file] }] };
  // label 0, header 1, body 2..5.
  const text = diffSelectionText(
    content,
    DIFF_PANE,
    { x: DIFF_CODE_X, y: 0 },
    { x: DIFF_CODE_X + 500, y: 2 },
    CLEAN_WIDTH,
    false,
    CLEAN_THEME,
    undefined,
  );
  expect(text).toBe("UNSTAGED\na.ts\n@@ -1,2 +1,2 @@");
});
