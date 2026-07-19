/**
 * Mouse drag-select → clipboard: the renderer's native selection ends in one
 * "selection" event on mouse-up; stage copies it (OSC 52) and notices. The
 * highlight is left standing, plain clicks stay silent, and a drag-END is
 * not a click — releasing over a panel row or a modal backdrop must not
 * trigger their click actions.
 */

import { afterEach, expect, test } from "bun:test";
import { newDiffViewBudget, fileContentToDiffFiles } from "../src/core/diffs";
import { resolveTheme } from "../src/hunkdiff/opentui";
import {
  paintedSelectionText,
  selectGeometry,
  type SelectTarget,
} from "../src/ui/lib/mainSelectView";
import { descendsFrom } from "../src/ui/lib/mouseDrag";
import { createFixtureRepo, launchApp, seedBasicRepo, type AppHarness } from "./harness";

let harness: AppHarness | null = null;

afterEach(() => {
  harness?.dispose();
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
  await app.press("6");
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
  await harness.press("RETURN");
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
  const geometry = selectGeometry(file, CLEAN_THEME, contentWidth, wrap, "hints");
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
  const geometry = selectGeometry(file, CLEAN_THEME, CLEAN_WIDTH, false, "hints");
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
  const geometry = selectGeometry(file, CLEAN_THEME, CLEAN_WIDTH, false, "hints");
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
