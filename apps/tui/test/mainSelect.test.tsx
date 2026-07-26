/**
 * Main-pane select mode (v in a file view): a line cursor over the read
 * view — enter at the top visible line, v anchors a range, y yanks the
 * renderer-accurate text and exits, esc/q exit without quitting the app.
 * The mode isolates the key chain (footer switches with it), and only file
 * views are eligible.
 */

import { afterEach, expect, test } from "bun:test";
import { newDiffViewBudget, fileContentToDiffFiles, patchToDiffFiles } from "../src/core/diffs";
import { resolveTheme } from "../src/hunkdiff/opentui";
import {
  clampSelectableRow,
  firstSelectableRow,
  lastSelectableRow,
  selectGeometry,
  selectLayoutEligible,
  selectRangeText,
  selectableRowAtOffset,
  stepSelectableRow,
  strideSelectableRow,
} from "../src/ui/lib/mainSelectView";
import { createFixtureRepo, launchApp, seedBasicRepo, type AppHarness } from "./harness";

let harness: AppHarness | null = null;

afterEach(async () => {
  await harness?.dispose();
  harness = null;
});

/** A committed clean file whose explorer view has enough numbered lines. */
function seedFileViewRepo() {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  const lines = Array.from({ length: 30 }, (_, i) => `line ${String(i + 1).padStart(2, "0")}`);
  repo.write("zz.txt", lines.join("\n") + "\n");
  repo.git("add zz.txt");
  repo.git('commit -m "add zz"');
  return repo;
}

/** 6 → last row (zz.txt sorts after README/src) → enter = focused file view. */
async function openFileView(app: AppHarness) {
  await app.waitForText("[2] Files");
  await app.press("6");
  await app.waitForText("▸  src/");
  await app.press(">");
  await app.waitForText("zz.txt (file)");
  await app.waitForText("line 01");
  await app.press("RETURN");
}

test("v enters select mode; v anchors; y yanks the range and exits", async () => {
  const repo = seedFileViewRepo();
  harness = await launchApp(repo, { width: 170 });
  await openFileView(harness);

  await harness.press("v");
  // The isolated mode owns the footer: its own hints, not the scroll keys'.
  const footer = await harness.waitForText("v anchor");
  expect(footer).toContain("y yank");

  // Cursor entered at the top visible line (line 01); j j v j selects 03-04.
  await harness.press("j");
  await harness.press("j");
  await harness.press("v");
  await harness.press("j");
  await harness.press("y");
  await harness.waitForText("yanked 2 lines");
  // Yank completes the gesture: the mode is gone, scroll hints are back.
  await harness.waitForGone("v anchor");

  // The view did not scroll away (cursor stayed within the viewport).
  expect(harness.screen()).toContain("line 01");
});

test("batched j presses each advance the cursor (stale-closure regression)", async () => {
  const repo = seedFileViewRepo();
  harness = await launchApp(repo, { width: 170 });
  await openFileView(harness);

  await harness.press("v");
  await harness.waitForText("v anchor");
  // One input chunk = one React tick: every j must still step once each
  // (movement computed inside the state updater, not from the render).
  await harness.type("jjj"); // cursor line 04
  await harness.press("v"); // anchor
  await harness.type("jj"); // cursor line 06
  await harness.press("y");
  await harness.waitForText("yanked 3 lines");
});

/** A committed clean 200-line file (3-digit numbering: no substring collisions). */
function seedTallFileRepo() {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  const lines = Array.from({ length: 200 }, (_, i) => `line ${String(i + 1).padStart(3, "0")}`);
  repo.write("zz.txt", lines.join("\n") + "\n");
  repo.git("add zz.txt");
  repo.git('commit -m "add zz"');
  return repo;
}

test("far jumps land on mounted rows and the view follows the cursor (tall file)", async () => {
  const repo = seedTallFileRepo();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");
  await harness.press("6");
  await harness.waitForText("▸  src/");
  await harness.press(">");
  await harness.waitForText("zz.txt (file)");
  await harness.waitForText("line 001");
  await harness.press("RETURN");

  await harness.press("v");
  await harness.waitForText("v anchor");
  // The cursor slice + scroll-follow: > jumps 190+ rows past the viewport
  // and the destination must be rendered (not a spacer) and scrolled to.
  await harness.press(">");
  await harness.waitForText("line 200");
  expect(harness.screen()).not.toContain("line 001");

  // Upward range across the jump target (also pins min/max range order).
  await harness.press("v"); // anchor at line 200
  await harness.waitForText("v clear anchor"); // live label: v now clears
  await harness.press("k");
  await harness.press("y");
  await harness.waitForText("yanked 2 lines");

  // < returns to the top in one keypress.
  await harness.press("v");
  await harness.press("<");
  await harness.waitForText("line 001");
  await harness.press("ESCAPE");
});

test("a same-title refresh that shrinks the file re-clamps instead of wedging", async () => {
  const repo = seedTallFileRepo();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");
  await harness.press("6");
  await harness.waitForText("▸  src/");
  await harness.press(">");
  await harness.waitForText("zz.txt (file)");
  await harness.press("RETURN");
  await harness.press("v");
  await harness.waitForText("v anchor");
  await harness.press(">"); // cursor on line 200
  await harness.waitForText("line 200");

  // Shrink the file under the open mode: the watcher refresh rebuilds the
  // same title, the mode survives, and the stored cursor (row ~200) must
  // re-clamp against the 50-row geometry — j/k keep working and y yanks a
  // real line ("nothing to yank" here was the review-caught wedge).
  const lines = Array.from({ length: 50 }, (_, i) => `line ${String(i + 1).padStart(3, "0")}`);
  repo.write("zz.txt", lines.join("\n") + "\n");
  await harness.waitForGone("line 200", 120);
  expect(harness.screen()).toContain("v anchor"); // mode survived the refresh
  await harness.press("k");
  await harness.press("y");
  await harness.waitForText("yanked 1 line");
});

test("a move and y landing in one input batch yank the moved-to range", async () => {
  const repo = seedFileViewRepo();
  harness = await launchApp(repo, { width: 170 });
  await openFileView(harness);

  await harness.press("v");
  await harness.waitForText("v anchor");
  await harness.press("v"); // anchor at line 01
  // j+y in ONE chunk: yank must see the moved cursor (ref-mirror rule) —
  // the stale-closure version reports "yanked 1 line".
  await harness.type("jy");
  await harness.waitForText("yanked 2 lines");
});

test("esc and q exit the mode without leaving the view or quitting", async () => {
  const repo = seedFileViewRepo();
  harness = await launchApp(repo, { width: 170 });
  await openFileView(harness);

  await harness.press("v");
  await harness.waitForText("v anchor");
  await harness.press("ESCAPE");
  await harness.waitForGone("v anchor");
  // Still the focused file view — esc exited the MODE, not the pane.
  expect(harness.screen()).toContain("zz.txt (file)");

  // q is INERT in select mode — deliberately not a back key (staging.back
  // takes q; this mode does not, because its product is unsaved comments and
  // q quits everywhere else). It must not quit, and must not exit either.
  await harness.press("v");
  await harness.waitForText("v anchor");
  await harness.press("q");
  expect(harness.quitCalled()).toBe(false);
  expect(harness.screen()).toContain("v anchor");
  expect(harness.screen()).toContain("zz.txt (file)");
});

test("v on a commit view enters the mode (the cursor spans every diff)", async () => {
  const repo = seedFileViewRepo();
  // Default width: the resolved layout is STACK, which the row map requires.
  harness = await launchApp(repo);
  await harness.waitForText("[2] Files");

  await harness.press("4");
  await harness.waitForText("add zz");
  await harness.press("RETURN"); // focus the commit view
  await harness.waitForText("Author:");
  await harness.press("v");
  const footer = await harness.waitForText("v anchor");
  expect(footer).toContain("c comment");
  await harness.press("ESCAPE");
  await harness.waitForGone("v anchor");
});

test("v refuses a split-layout diff and names the file-view escape hatch", async () => {
  const repo = seedFileViewRepo();
  // Wide enough that "auto" resolves to split; the row map is stack-only.
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");
  await harness.press("4");
  await harness.waitForText("add zz");
  await harness.press("RETURN");
  await harness.waitForText("Author:");
  await harness.press("v");
  await harness.waitForText("select needs stack layout");
  expect(harness.screen()).not.toContain("v anchor");
});

test("a file dirty in BOTH sections keeps the mode across an unrelated refresh", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("aa.txt", "aa 1\naa 2\naa 3\n");
  repo.write("mm.txt", ["mm 1", "mm 2", "mm 3", "mm 4", "mm 5", "mm 6"].join("\n") + "\n");
  repo.git("add aa.txt mm.txt");
  repo.git('commit -qm "add aa and mm"');
  // mm.txt dirty in BOTH sections: the overview renders its path twice.
  repo.write("mm.txt", ["mm one", "mm 2", "mm 3", "mm 4", "mm 5", "mm 6"].join("\n") + "\n");
  repo.git("add mm.txt");
  repo.write("mm.txt", ["mm one", "mm 2", "mm 3", "mm 4", "mm 5", "mm six"].join("\n") + "\n");

  harness = await launchApp(repo);
  await harness.waitForText("[2] Files");
  await harness.press("1");
  await harness.waitForText("mm six");
  await harness.press("RETURN");
  await harness.press("v");
  await harness.waitForText("v anchor");

  // An unrelated file turns dirty. It sorts before mm.txt in the unstaged
  // patch, so mm.txt's POSITIONAL HunkDiffFile id shifts and the stored id
  // misses — the path fallback has to answer, and it can only do that scoped
  // to the section (the path matches twice across the whole stream). This is
  // the arc's own use case: reviewing while an agent keeps writing.
  repo.write("aa.txt", "aa one\naa 2\naa 3\n");
  await harness.waitForText("aa one");
  expect(harness.screen()).toContain("v anchor");
});

test("widening the terminal into split layout exits an open mode", async () => {
  const repo = seedFileViewRepo();
  // Narrow enough that "auto" resolves to stack, so v is accepted.
  harness = await launchApp(repo, { width: 120 });
  await harness.waitForText("[2] Files");
  await harness.press("4");
  await harness.waitForText("add zz");
  await harness.press("RETURN");
  await harness.waitForText("Author:");
  await harness.press("v");
  await harness.waitForText("v anchor");

  // The row map is measured STACK; past SPLIT_LAYOUT_MIN_WIDTH the pane
  // renders split rows, so a surviving cursor would paint on rows nobody is
  // looking at and c/y would answer for lines nothing highlighted. enter()
  // only refuses at open time — the App must exit the mode on the flip.
  await harness.resize(170);
  await harness.waitForGone("v anchor");
  // Still on the commit view, just out of the mode.
  expect(harness.screen()).toContain("Author:");
});

test("j at a file boundary clamps with a notice while a range is anchored", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("README.md", "# fixture changed\n");
  repo.write("src/app.ts", "const alpha = 2;\n");
  harness = await launchApp(repo);
  await harness.waitForText("[2] Files");
  await harness.press("1"); // status: the whole working tree, several files
  await harness.waitForText("# fixture changed");
  await harness.press("RETURN"); // focus the diff — v lives in the main context

  await harness.press("v");
  await harness.waitForText("v anchor");
  await harness.press("v"); // anchor the range in the first file
  await harness.waitForText("v clear anchor");
  // Past the first file's last row: a comment anchors ONE path:start-end, so
  // the range clamps instead of silently losing the anchor.
  await harness.type("jjjjjj");
  await harness.waitForText("ranges stay within one file");
});

// ── unit: the yank text is what the screen shows (blank lines preserved) ──

test("selectRangeText yields the rendered lines, preserving blanks", () => {
  const theme = resolveTheme("github-dark-default", null);
  const budget = newDiffViewBudget();
  const file = fileContentToDiffFiles("t.ts", "alpha\n\n\tindented\nomega\n", budget)[0]!;
  const geometry = selectGeometry(file, theme, 80, false, "hints", undefined);

  const first = firstSelectableRow(geometry);
  expect(first).toBeGreaterThanOrEqual(0);
  // The hidden hunk header is not selectable; the cursor space starts at a line.
  expect(selectableRowAtOffset(geometry, 0)).toBe(first);

  // All four lines as RENDERED: the blank is preserved; the tab is expanded
  // to stage's two-space policy (copy-what-you-see, documented in the lib).
  const all = selectRangeText(geometry, first, first + 3, 80, theme);
  expect(all).toBe("alpha\n\n  indented\nomega\n");

  // A single blank line is yankable as "\n", not "".
  expect(selectRangeText(geometry, first + 1, first + 1, 80, theme)).toBe("\n");

  // Movement skips the hidden header: stepping up from the first line stays.
  expect(stepSelectableRow(geometry, first, -1)).toBe(first);
});

// ── unit: page strides rest where the cursor is allowed to rest ──────────────

/** A compact TWO-HUNK diff: `@@` headers and a `···` collapsed gap between the
 *  content rows — the rows a stride must travel over but never land on. */
function compactTwoHunkGeometry() {
  const theme = resolveTheme("github-dark-default", null);
  const patch = [
    "diff --git a/t.ts b/t.ts",
    "--- a/t.ts",
    "+++ b/t.ts",
    "@@ -1,5 +1,5 @@",
    " a1",
    " a2",
    "-a3",
    "+b3",
    " a4",
    " a5",
    "@@ -40,5 +40,5 @@",
    " c1",
    " c2",
    "-c3",
    "+d3",
    " c4",
    " c5",
    "",
  ].join("\n");
  const file = patchToDiffFiles(patch, "unit", newDiffViewBudget())[0]!;
  // fileViewStyle undefined = the compact render, hunk headers shown.
  return { geometry: selectGeometry(file, theme, 80, false, undefined, undefined), theme };
}

test("strideSelectableRow lands only on rows the cursor may rest on", () => {
  const { geometry } = compactTwoHunkGeometry();
  // The view really does contain the dead rows this is about.
  const types = geometry.plannedRows.map((planned) => planned.row.type);
  expect(types).toContain("hunk-header");
  expect(types).toContain("collapsed");

  // ctrl+d/ctrl+u/pgdn/pgup pass ANY stride height here. Every landing must be
  // a row clampSelectableRow agrees with: when it does not, the cursor band
  // paints on the gap while c/y silently act on the next content line
  // (review-caught — the painted range and the recorded range disagreed).
  const first = firstSelectableRow(geometry);
  const last = lastSelectableRow(geometry);
  for (let cells = 1; cells <= geometry.rowBounds.length + 2; cells += 1) {
    for (const [from, direction] of [
      [first, 1],
      [last, -1],
      [first + 2, 1],
      [last - 2, -1],
    ] as Array<[number, 1 | -1]>) {
      const landed = strideSelectableRow(geometry, from, direction, cells);
      expect(geometry.plannedRows[landed]!.row.type).toBe("stack-line");
      expect(clampSelectableRow(geometry, landed)).toBe(landed);
      // A stride never yanks nothing: the landing row has real text.
      expect(
        selectRangeText(geometry, landed, landed, 80, resolveTheme("github-dark-default", null)),
      ).not.toBe("");
    }
  }
});

test("selectLayoutEligible refuses split for compact diffs, never for file views", () => {
  expect(selectLayoutEligible({ kind: "diff" }, "split")).toBe(false);
  expect(selectLayoutEligible({ kind: "diff" }, "stack")).toBe(true);
  expect(selectLayoutEligible({ kind: "diff", fileView: "hints" }, "split")).toBe(true);
  expect(selectLayoutEligible({ kind: "commit" }, "split")).toBe(false);
  expect(selectLayoutEligible({ kind: "commit" }, "stack")).toBe(true);
  expect(selectLayoutEligible({ kind: "log" }, "stack")).toBe(false);
});
