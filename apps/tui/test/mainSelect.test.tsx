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
  entrySelectSide,
  firstSelectableRow,
  flipSelectSide,
  hasSelectableRow,
  lastSelectableRow,
  selectGeometry,
  selectRangeAnchor,
  selectRangeText,
  selectableRowAtOffset,
  selectableRowForLine,
  selectedLineAt,
  sideCell,
  stepSelectableRow,
  streamFiles,
  strideSelectableRow,
  type SelectSide,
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

/** E → last row (zz.txt sorts after README/src) → enter = focused file view. */
async function openFileView(app: AppHarness) {
  await app.waitForText("[2] Files");
  await app.press("E");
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
  expect(footer).toContain("ctrl+o yank");

  // Cursor entered at the top visible line (line 01); j j v j selects 03-04.
  await harness.press("j");
  await harness.press("j");
  await harness.press("v");
  await harness.press("j");
  await harness.press("o", { ctrl: true });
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
  await harness.press("o", { ctrl: true });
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
  await harness.press("E");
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
  await harness.press("o", { ctrl: true });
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
  await harness.press("E");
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
  await harness.press("o", { ctrl: true });
  await harness.waitForText("yanked 1 line");
});

test("a move and y landing in one input batch yank the moved-to range", async () => {
  const repo = seedFileViewRepo();
  harness = await launchApp(repo, { width: 170 });
  await openFileView(harness);

  await harness.press("v");
  await harness.waitForText("v anchor");
  await harness.press("v"); // anchor at line 01
  // j + ctrl+o in ONE chunk (0x0f is ctrl+o's byte): the yank must see the moved
  // cursor (ref-mirror rule) — the stale-closure version reports "yanked 1
  // line". Batching is the whole point, so this stays one write rather than two
  // press() calls.
  await harness.type("j\x0f");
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

test("tab is inert under stack layout and leaves an open range alone", async () => {
  const repo = seedFileViewRepo();
  harness = await launchApp(repo, { width: 170 });
  await openFileView(harness);

  await harness.press("v");
  await harness.waitForText("v anchor");
  await harness.press("v"); // anchor at line 01
  await harness.waitForText("v clear anchor");
  // A stack row IS one line, so there is no other column to move to. The key
  // must not move the cursor, drop the anchor, or leave the mode — the range
  // still covers exactly the two lines j walked over.
  await harness.press("TAB");
  await harness.press("j");
  await harness.press("TAB");
  expect(harness.screen()).toContain("v clear anchor");
  await harness.press("o", { ctrl: true });
  await harness.waitForText("yanked 2 lines");
});

test("v on a commit view enters the mode (the cursor spans every diff)", async () => {
  const repo = seedFileViewRepo();
  // Default width: the resolved layout is STACK, which the row map requires.
  harness = await launchApp(repo);
  await harness.waitForText("[2] Files");

  await harness.press("4");
  await harness.waitForText("add zz");
  await harness.press("0"); // focus the commit view
  await harness.waitForText("Author:");
  await harness.press("v");
  const footer = await harness.waitForText("v anchor");
  expect(footer).toContain("c comment");
  await harness.press("ESCAPE");
  await harness.waitForGone("v anchor");
});

test("v opens the mode on a SPLIT-rendered commit view; tab is inert on a stacked file", async () => {
  const repo = seedFileViewRepo();
  // Wide enough that "auto" resolves to split — the layout the mode refused.
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");
  await harness.press("4");
  await harness.waitForText("add zz");
  await harness.press("0");
  await harness.waitForText("Author:");
  await harness.press("v");
  const footer = await harness.waitForText("v anchor");
  expect(footer).toContain("ctrl+o yank");
  expect(footer).not.toContain("needs stack layout");
  // The commit ADDS zz.txt, so the file has no old side to render: it stacks
  // inside the split pane (resolveFileLayout), and a stack row IS one line —
  // tab has nowhere to go and says nothing, exactly as under a stack pane.
  await harness.press("TAB");
  expect(harness.screen()).not.toContain("no old-side lines here");
  // The cursor never moved — the mode is still live on the one column there is.
  await harness.press("o", { ctrl: true });
  await harness.waitForText("yanked 1 line");
});

/** One file whose single change REPLACES a line: the split render pairs the
 *  deletion and the addition on one row, so BOTH columns are addressable. */
function seedReplacedLineRepo() {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("zz.txt", ["keep one", "OLDPHRASE here", "keep two"].join("\n") + "\n");
  repo.git("add zz.txt");
  repo.git('commit -qm "add zz"');
  repo.write("zz.txt", ["keep one", "NEWPHRASE here", "keep two"].join("\n") + "\n");
  return repo;
}

test("tab moves to the other column in split and drops the range with it", async () => {
  harness = await launchApp(seedReplacedLineRepo(), { width: 170 });
  await harness.waitForText("[2] Files");
  await harness.press("1"); // the working-tree diff honors the layout setting
  await harness.waitForText("NEWPHRASE here");
  await harness.press("0");
  await harness.press("v");
  await harness.waitForText("v anchor");
  await harness.press("v"); // anchor a range in the right column
  await harness.waitForText("v clear anchor");

  // Ranges are column-scoped (decision 1), so the flip says what it cost. The
  // notice only fires on a SUCCESSFUL flip, which is what proves tab landed.
  await harness.press("TAB");
  await harness.waitForText("range cleared — ranges stay in one column");
  await harness.press("o", { ctrl: true });
  await harness.waitForText("yanked 1 line");
});

test("a layout flip re-anchors the select cursor by line", async () => {
  harness = await launchApp(seedReplacedLineRepo(), { width: 120 });
  await harness.waitForText("[2] Files");
  await harness.press("1");
  await harness.waitForText("NEWPHRASE here");
  await harness.press("0");
  await harness.press("v");
  await harness.waitForText("v anchor");
  // Down to "keep two" (new line 3). Stack sequences the change block as
  // deletion-then-addition, so that line is planned row 4 there and row 3 in
  // split, where the pair shares one row — the index alone means nothing.
  await harness.type("jjj");

  await harness.resize(170);
  expect(harness.screen()).not.toContain("select closed");
  await harness.waitForText("v anchor"); // still in the mode
  // The comment names the LINE the cursor re-anchored to: the same one the
  // reader was on before the resize, not the row that index now happens to be.
  await harness.press("c");
  await harness.waitForText("esc cancel");
  await harness.type("after the flip");
  await harness.press("s", { ctrl: true });
  await harness.waitForText("commented zz.txt:3");
});

/** A committed file with one line deleted in the worktree — the deletion's OLD
 *  number (4) also names a surviving line on the NEW side, which is what makes
 *  a side-blind re-anchor land somewhere plausible and wrong. */
function seedDeletedLineRepo() {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("zz.txt", ["aa1", "bb2", "cc3", "DELETEME", "ee5", "ff6", "gg7"].join("\n") + "\n");
  repo.git("add zz.txt");
  repo.git('commit -qm "add zz"');
  repo.write("zz.txt", ["aa1", "bb2", "cc3", "ee5", "ff6", "gg7"].join("\n") + "\n");
  return repo;
}

test("a flip off a deletion row keeps the cursor on the DELETED line", async () => {
  harness = await launchApp(seedDeletedLineRepo(), { width: 120 });
  await harness.waitForText("[2] Files");
  await harness.press("1");
  await harness.waitForText("DELETEME");
  await harness.press("0");
  await harness.press("v");
  await harness.waitForText("v anchor");
  await harness.type("jjj"); // aa1 → bb2 → cc3 → the deletion row (old line 4)

  // The stack cursor's line is an OLD-side 4, and new-side 4 is ee5 here: a
  // lookup that ignored the side would re-anchor onto ee5 with no notice, and
  // the next c/y would act on a line the reader never selected. The cursor
  // follows its LINE into split's left pane instead.
  await harness.resize(170);
  expect(harness.screen()).not.toContain("select closed");
  await harness.press("c");
  // A deletion anchor has no new-side row to hang a card on, so the composer is
  // the modal — and its title names the line the cursor really is on.
  await harness.waitForText("comment on zz.txt:4");
  await harness.type("the removed line");
  await harness.press("s", { ctrl: true });
  await harness.waitForText("commented zz.txt:4 (1 total)");
  await harness.type("#");
  await harness.waitForText("review comments (1)");
  // The captured code is the witness: ee5 would mean the cursor moved.
  expect(harness.screen()).toContain("DELETEME");
});

test("v on a wholly deleted file opens the mode on its one column", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("gone.txt", ["one", "two", "three"].join("\n") + "\n");
  repo.git("add gone.txt");
  repo.git('commit -qm "add gone"');
  repo.git("rm -q gone.txt");

  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");
  await harness.press("1");
  await harness.waitForText("STAGED CHANGES");
  await harness.press("0");
  // The file has no new side, so it renders STACKED even at this width
  // (resolveFileLayout) and its rows carry old numbers. Entry must land on them
  // rather than report "nothing to select" over a screen full of visible
  // deleted code — the controller wiring of entrySelectSide, not just the
  // helper. (Before the collapse this file rendered split, and the same
  // requirement fell on the LEFT column.)
  await harness.press("v");
  await harness.waitForText("v anchor");
  expect(harness.screen()).not.toContain("nothing to select");
  await harness.press("o", { ctrl: true });
  await harness.waitForText("yanked 1 line");
});

test("a whole-file deletion is UNDISTURBED by a resize across the split threshold", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("gone.txt", ["one", "two", "three"].join("\n") + "\n");
  repo.git("add gone.txt");
  repo.git('commit -qm "add gone"');
  repo.git("rm -q gone.txt");

  harness = await launchApp(repo, { width: 120 });
  await harness.waitForText("[2] Files");
  await harness.press("1");
  await harness.waitForText("STAGED CHANGES"); // the content, not the sidebar
  await harness.press("0");
  await harness.press("v");
  await harness.waitForText("v anchor");

  // Every row is a deletion, so the cursor's stored line is an OLD-side number.
  // The pane crosses into split, but THIS file does not: a file with one side
  // stacks at any width (resolveFileLayout), so its rows keep their indexes and
  // the re-anchor is a no-op — a stronger guarantee than the flip it used to
  // survive, and the reader never even sees the layout move under them.
  await harness.resize(170);
  expect(harness.screen()).not.toContain("select closed");
  await harness.press("o", { ctrl: true });
  await harness.waitForText("yanked 1 line");
});

/** A tracked file that was EMPTY and gained lines: every row is an addition and
 *  there is no context, but the file itself still has both sides (git calls it
 *  a change, not a creation) — so it renders SPLIT with an all-empty left
 *  column, which is the shape `tab` has to refuse. */
function seedFilledEmptyFileRepo() {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("grew.txt", "");
  repo.git("add grew.txt");
  repo.git('commit -qm "add empty grew"');
  repo.write("grew.txt", ["first line", "second line"].join("\n") + "\n");
  return repo;
}

test("tab refuses a column with no lines, and says why", async () => {
  harness = await launchApp(seedFilledEmptyFileRepo(), { width: 170 });
  await harness.waitForText("[2] Files");
  await harness.press("1"); // the working-tree diff honors the layout setting
  await harness.waitForText("first line");
  await harness.press("0");
  await harness.press("v");
  await harness.waitForText("v anchor");

  // Two real columns, one of them empty end to end (decision 7): tab refuses
  // and SAYS so, rather than parking the cursor on an `empty` filler. The
  // silent refusal is for a stacked file, which has no second column to point
  // at — see the commit-view case above.
  await harness.press("TAB");
  await harness.waitForText("no old-side lines here");
  // The cursor never moved.
  await harness.press("o", { ctrl: true });
  await harness.waitForText("yanked 1 line");
});

test("a stack range spanning both columns PINS the layout instead of dying", async () => {
  harness = await launchApp(seedReplacedLineRepo(), { width: 120 });
  await harness.waitForText("[2] Files");
  await harness.press("1");
  await harness.waitForText("NEWPHRASE here");
  await harness.press("0");
  await harness.press("v");
  await harness.waitForText("v anchor");
  await harness.press("j"); // the deletion row — an OLD-side line
  await harness.press("v"); // anchor it
  await harness.waitForText("v clear anchor");
  await harness.press("j"); // the addition row — a NEW-side line

  // Stack sequences the pair, so a range legitimately covers both columns, and
  // split (ranges are column-scoped, decision 1) cannot represent it. This USED
  // to exit loudly — decision 1 weighed that against silently dropping half the
  // range, and loud was right of those two. Revisited 2026-07-29 with a third
  // option: hold the layout the range was built under, so nothing is lost and
  // the situation never arises. Measured cost of the old behavior: the mode
  // exited entirely (cursor gone, not just the anchor) AND the flip re-laid the
  // diff out, moving the lines being selected off screen.
  await harness.resize(170);
  await harness.waitForText("v clear anchor");
  expect(harness.screen()).not.toContain("select closed");
  // Auto re-resolves the moment the range stops spanning sides: 170 columns
  // justified split all along, and clearing the anchor releases the pin.
  await harness.press("v");
  await harness.waitUntil(
    () =>
      harness!
        .screen()
        .split("\n")
        .some((row) => row.includes("OLDPHRASE here") && row.includes("NEWPHRASE here")),
    "layout re-resolves to split",
  );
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
  await harness.press("0");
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

test("widening the terminal into split layout keeps an open mode", async () => {
  const repo = seedFileViewRepo();
  // Narrow enough that "auto" resolves to stack.
  harness = await launchApp(repo, { width: 120 });
  await harness.waitForText("[2] Files");
  await harness.press("4");
  await harness.waitForText("add zz");
  await harness.press("0");
  await harness.waitForText("Author:");
  await harness.press("v");
  await harness.waitForText("v anchor");

  // Every row of this commit is an addition, so the cursor's line exists in
  // the split render's right column: the mode re-anchors instead of dying.
  await harness.resize(170);
  await harness.waitForText("v anchor");
  expect(harness.screen()).toContain("Author:");
  await harness.press("o", { ctrl: true });
  await harness.waitForText("yanked 1 line");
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
  await harness.press("0"); // focus the diff — v lives in the main context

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
function compactTwoHunkGeometry(layout: "split" | "stack" = "stack") {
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
  return { geometry: selectGeometry(file, theme, 80, false, undefined, undefined, layout), theme };
}

// Both layouts, both columns: a stride is a geometry walk, and split gives it a
// second index space (paired rows) plus rows that are dead in ONE column only.
for (const [layout, side] of [
  ["stack", "new"],
  ["split", "new"],
  ["split", "old"],
] as Array<["split" | "stack", SelectSide]>) {
  test(`strideSelectableRow lands only on rows the cursor may rest on (${layout}/${side})`, () => {
    const { geometry } = compactTwoHunkGeometry(layout);
    // The view really does contain the dead rows this is about.
    const types = geometry.plannedRows.map((planned) => planned.row.type);
    expect(types).toContain("hunk-header");
    expect(types).toContain("collapsed");
    expect(types).toContain(layout === "split" ? "split-line" : "stack-line");

    // ctrl+d/ctrl+u/pgdn/pgup pass ANY stride height here. Every landing must be
    // a row clampSelectableRow agrees with: when it does not, the cursor band
    // paints on the gap while c/y silently act on the next content line
    // (review-caught — the painted range and the recorded range disagreed).
    const first = firstSelectableRow(geometry, side);
    const last = lastSelectableRow(geometry, side);
    for (let cells = 1; cells <= geometry.rowBounds.length + 2; cells += 1) {
      for (const [from, direction] of [
        [first, 1],
        [last, -1],
        [first + 2, 1],
        [last - 2, -1],
      ] as Array<[number, 1 | -1]>) {
        const landed = strideSelectableRow(geometry, from, direction, cells, side);
        expect(sideCell(geometry.plannedRows[landed]!, side)).not.toBeNull();
        expect(clampSelectableRow(geometry, landed, side)).toBe(landed);
        // A stride never yanks nothing: the landing row has real text.
        expect(
          selectRangeText(
            geometry,
            landed,
            landed,
            80,
            resolveTheme("github-dark-default", null),
            side,
          ),
        ).not.toBe("");
      }
    }
  });
}

// ── unit: the cursor gains a side ───────────────────────────────────────────
//
// Split pairs a deletion with an addition on ONE row and pads the short side
// with an `empty` filler, so a row can be live in one column and dead in the
// other. Everything below is measured against the layout the pane really
// renders — the gates that keep split users out of the mode are PR3's to lift.

const THEME = resolveTheme("github-dark-default", null);
const WIDTH = 80;

/**
 * A change block with unequal sides, twice over:
 *
 * ```
 *   context   alpha    | alpha
 *   deletion  old-one  | new-one    addition   ← paired
 *   deletion  old-two  | (empty)               ← dead in the right column
 *   context   bravo    | bravo
 *   (empty)            | new-extra  addition   ← dead in the left column
 *   context   charlie  | charlie
 * ```
 *
 * Old lines 1-5 are alpha/old-one/old-two/bravo/charlie; new lines 1-5 are
 * alpha/new-one/bravo/new-extra/charlie.
 */
function unevenGeometry(layout: "split" | "stack") {
  const patch = [
    "diff --git a/t.ts b/t.ts",
    "--- a/t.ts",
    "+++ b/t.ts",
    "@@ -1,5 +1,5 @@",
    " alpha",
    "-old-one",
    "-old-two",
    "+new-one",
    " bravo",
    "+new-extra",
    " charlie",
    "",
  ].join("\n");
  const file = patchToDiffFiles(patch, "unit", newDiffViewBudget())[0]!;
  return selectGeometry(file, THEME, WIDTH, false, undefined, undefined, layout);
}

/**
 * A MODIFIED file whose only hunk is a run of deletions (what `git diff -U0`
 * emits for a removed block): the right column is empty down its whole length,
 * decision 7's case, and the file stays two-sided so the split render is real —
 * a wholly deleted FILE stacks instead (resolveFileLayout).
 */
function deletionHunkGeometry(layout: "split" | "stack") {
  const patch = [
    "diff --git a/t.ts b/t.ts",
    "--- a/t.ts",
    "+++ b/t.ts",
    "@@ -1,3 +0,0 @@",
    "-one",
    "-two",
    "-three",
    "",
  ].join("\n");
  const file = patchToDiffFiles(patch, "unit", newDiffViewBudget())[0]!;
  return selectGeometry(file, THEME, WIDTH, false, undefined, undefined, layout);
}

/** A whole-file deletion — no new-side row anywhere (decision 7's case). */
function pureDeletionGeometry(layout: "split" | "stack") {
  const patch = [
    "diff --git a/gone.ts b/gone.ts",
    "deleted file mode 100644",
    "--- a/gone.ts",
    "+++ /dev/null",
    "@@ -1,3 +0,0 @@",
    "-one",
    "-two",
    "-three",
    "",
  ].join("\n");
  const file = patchToDiffFiles(patch, "unit", newDiffViewBudget())[0]!;
  return selectGeometry(file, THEME, WIDTH, false, undefined, undefined, layout);
}

test("streamFiles measures the layout the pane renders, not a stack stand-in", () => {
  const patch = [
    "diff --git a/t.ts b/t.ts",
    "--- a/t.ts",
    "+++ b/t.ts",
    "@@ -1,5 +1,5 @@",
    " alpha",
    "-old-one",
    "-old-two",
    "+new-one",
    " bravo",
    "+new-extra",
    " charlie",
    "",
  ].join("\n");
  const content = {
    kind: "diff" as const,
    title: "Working tree",
    sections: [{ label: undefined, files: patchToDiffFiles(patch, "t", newDiffViewBudget()) }],
  };

  // streamFiles is select mode's ENTIRE geometry source, and it builds its own
  // option bag — a stack literal there outranks anything selectGeometry is
  // told, and every cursor row would be measured against rows the reader is
  // not looking at.
  const split = streamFiles(content, WIDTH, false, THEME, undefined, undefined, "split")[0]!;
  const stack = streamFiles(content, WIDTH, false, THEME, undefined, undefined, "stack")[0]!;
  const typesOf = (entry: typeof split) =>
    new Set(entry.geometry.plannedRows.map((planned) => planned.row.type));
  expect(typesOf(split)).toContain("split-line");
  expect(typesOf(split)).not.toContain("stack-line");
  expect(typesOf(stack)).toContain("stack-line");
  expect(typesOf(stack)).not.toContain("split-line");
  // Split PAIRS the three-line change block into two rows; stack sequences it
  // into three — the row counts must differ, or the placement is a stack one.
  expect(split.geometry.plannedRows.length).toBeLessThan(stack.geometry.plannedRows.length);
  expect(split.bodyHeight).toBeLessThan(stack.bodyHeight);
  // Default (omitted) stays stack: every existing caller is unchanged.
  expect(streamFiles(content, WIDTH, false, THEME, undefined, undefined)[0]!.bodyHeight).toBe(
    stack.bodyHeight,
  );
});

test("sideCell projects a split row per column and returns null for the filler", () => {
  const split = unevenGeometry("split");
  const paired = selectableRowForLine(split, 2, "new");
  const deletionOnly = selectableRowForLine(split, 3, "old");
  const additionOnly = selectableRowForLine(split, 4, "new");
  expect(paired).toBeGreaterThanOrEqual(0);
  expect(deletionOnly).toBeGreaterThanOrEqual(0);
  expect(additionOnly).toBeGreaterThanOrEqual(0);

  // The paired row is two different lines, one per column.
  const left = sideCell(split.plannedRows[paired]!, "old")!;
  const right = sideCell(split.plannedRows[paired]!, "new")!;
  expect(left).toMatchObject({ kind: "deletion", sign: "-", oldLineNumber: 2, textSide: "left" });
  expect(left.newLineNumber).toBeUndefined();
  expect(right).toMatchObject({ kind: "addition", sign: "+", newLineNumber: 2, textSide: "right" });
  expect(right.oldLineNumber).toBeUndefined();

  // A filler is nothing to rest on, yank or comment.
  expect(sideCell(split.plannedRows[deletionOnly]!, "new")).toBeNull();
  expect(sideCell(split.plannedRows[additionOnly]!, "old")).toBeNull();
  // Structural rows are null in BOTH columns.
  const header = split.plannedRows.findIndex((planned) => planned.row.type === "hunk-header");
  expect(sideCell(split.plannedRows[header]!, "new")).toBeNull();
  expect(sideCell(split.plannedRows[header]!, "old")).toBeNull();

  // A stack row IS one line: either side returns it, and no text filter applies
  // (the split `side` option would drop half the row's text).
  const stack = unevenGeometry("stack");
  const stackRow = stack.plannedRows[selectableRowForLine(stack, 2, "new")]!;
  expect(sideCell(stackRow, "new")).toEqual(sideCell(stackRow, "old")!);
  expect(sideCell(stackRow, "new")!.textSide).toBeUndefined();
});

test("cursor movement skips rows whose column holds an empty cell", () => {
  const split = unevenGeometry("split");
  const pairedRow = selectableRowForLine(split, 2, "new");
  const bravoRow = selectableRowForLine(split, 3, "new");
  const deletionOnlyRow = selectableRowForLine(split, 3, "old");
  const additionOnlyRow = selectableRowForLine(split, 4, "new");
  const charlieRow = selectableRowForLine(split, 5, "new");

  // The rows really are adjacent — the skip below is a skip, not a no-op.
  expect(deletionOnlyRow).toBe(pairedRow + 1);
  expect(additionOnlyRow).toBe(bravoRow + 1);

  // Right column: the deletion-only row has no line there, so j steps past it.
  expect(stepSelectableRow(split, pairedRow, 1, "new")).toBe(bravoRow);
  expect(stepSelectableRow(split, bravoRow, -1, "new")).toBe(pairedRow);
  // Left column: the addition-only row is the dead one instead.
  expect(stepSelectableRow(split, bravoRow, 1, "old")).toBe(charlieRow);
  expect(stepSelectableRow(split, charlieRow, -1, "old")).toBe(bravoRow);
  // ...and the deletion-only row IS reachable there.
  expect(stepSelectableRow(split, pairedRow, 1, "old")).toBe(deletionOnlyRow);

  // Edges are per column: the right column's last line is charlie either way,
  // but a cursor parked on a dead row re-lands on a live one.
  expect(clampSelectableRow(split, deletionOnlyRow, "new")).toBe(bravoRow);
  expect(clampSelectableRow(split, additionOnlyRow, "old")).toBe(charlieRow);
  // The stored line carries the COLUMN it is a number of: old 2 and new 2 are
  // different lines here, and a flip that re-found one as the other would move
  // the reader's cursor silently.
  expect(selectedLineAt(split, pairedRow, "old")).toEqual({ line: 2, side: "old" });
  expect(selectedLineAt(split, pairedRow, "new")).toEqual({ line: 2, side: "new" });
  expect(selectedLineAt(split, additionOnlyRow, "old")).toBeNull();

  // A stack deletion row has no new number: the fallback answers with the OLD
  // one AND says so, which is what keeps the flip lookup on the left column.
  const stack = unevenGeometry("stack");
  const stackDeletion = selectableRowForLine(stack, 3, "old");
  expect(selectedLineAt(stack, stackDeletion, "new")).toEqual({ line: 3, side: "old" });
});

test("a range is column-scoped: yank text is that column's plain lines", () => {
  const split = unevenGeometry("split");
  const first = firstSelectableRow(split, "new");
  const last = lastSelectableRow(split, "old");

  // One range of ROWS, two answers — each column's own lines, fillers dropped,
  // no signs and no `@@` (decision 4).
  expect(selectRangeText(split, first, last, WIDTH, THEME, "new")).toBe(
    "alpha\nnew-one\nbravo\nnew-extra\ncharlie\n",
  );
  expect(selectRangeText(split, first, last, WIDTH, THEME, "old")).toBe(
    "alpha\nold-one\nold-two\nbravo\ncharlie\n",
  );

  // Stack is untouched: one column, every line in build order.
  const stack = unevenGeometry("stack");
  expect(
    selectRangeText(stack, firstSelectableRow(stack), lastSelectableRow(stack), WIDTH, THEME),
  ).toBe("alpha\nold-one\nold-two\nnew-one\nbravo\nnew-extra\ncharlie\n");
});

test("tab clears a live anchor, and is refused on a column with no lines", () => {
  const split = unevenGeometry("split");
  const additionOnlyRow = selectableRowForLine(split, 4, "new");
  const charlieRow = selectableRowForLine(split, 5, "new");

  // Flipping off a row that is dead in the target column re-lands the cursor
  // rather than parking it on the filler, and says the range went with it.
  const flipped = flipSelectSide(split, {
    side: "new",
    cursor: additionOnlyRow,
    anchor: firstSelectableRow(split, "new"),
  })!;
  expect(flipped).toMatchObject({ side: "old", cursor: charlieRow, clearedAnchor: true });
  expect(flipped.cursorLine).toEqual({ line: 5, side: "old" });
  // No range open, nothing to announce.
  expect(
    flipSelectSide(split, { side: "old", cursor: charlieRow, anchor: null })!.clearedAnchor,
  ).toBe(false);

  // A deletion-only hunk has no right column at all: refuse, cursor unchanged.
  const gone = deletionHunkGeometry("split");
  expect(hasSelectableRow(gone, "old")).toBe(true);
  expect(hasSelectableRow(gone, "new")).toBe(false);
  expect(
    flipSelectSide(gone, { side: "old", cursor: firstSelectableRow(gone, "old"), anchor: null }),
  ).toBeNull();
});

test("v on a deletion-only hunk opens in the LEFT column", () => {
  // Split: no new-side row exists, so the entry side falls back rather than
  // reporting "nothing to select" over a screen full of deleted code.
  expect(entrySelectSide(deletionHunkGeometry("split"))).toBe("old");
  expect(entrySelectSide(unevenGeometry("split"))).toBe("new");
  // Stack is one column per row and every row answers to "new" — unchanged.
  expect(entrySelectSide(deletionHunkGeometry("stack"))).toBe("new");
});

test("a wholly deleted file is STACK-rendered inside a split pane", () => {
  // The empty column is the whole point: a created or deleted file has nothing
  // to put in it, so it renders full width and the cursor has ONE column —
  // both sides answer, and `tab` has nowhere to go (resolveFileLayout).
  const gone = pureDeletionGeometry("split");
  expect(gone.plannedRows.every((planned) => planned.row.type !== "split-line")).toBe(true);
  expect(gone.rowBounds).toEqual(pureDeletionGeometry("stack").rowBounds);
  expect(hasSelectableRow(gone, "old")).toBe(true);
  expect(hasSelectableRow(gone, "new")).toBe(true);
  expect(entrySelectSide(gone)).toBe("new");
  // A file with both sides is unaffected — it still splits.
  expect(
    unevenGeometry("split").plannedRows.some((planned) => planned.row.type === "split-line"),
  ).toBe(true);
});

test("a comment made from the left column carries a usable jumpLine", () => {
  const split = unevenGeometry("split");
  const deletionOnlyRow = selectableRowForLine(split, 3, "old");

  // The range is pure deletion, so its own numbers name nothing on disk. The
  // jump target is the nearest surviving NEW-side line — which is only findable
  // because nearestNewLine scans the new side regardless of the cursor's
  // column. Side-parameterizing it makes this null and the comment un-openable.
  const fromLeft = selectRangeAnchor(
    split,
    deletionOnlyRow,
    deletionOnlyRow,
    WIDTH,
    THEME,
    40,
    "old",
  )!;
  expect(fromLeft).toMatchObject({ start: 3, end: 3, side: "old", jumpLine: 2, hidden: 0 });
  expect(fromLeft.anchor).toEqual([{ line: 3, side: "old", sign: "-", code: "old-two" }]);

  // The right column addresses new-side numbers and jumps to itself.
  const additionRow = selectableRowForLine(split, 4, "new");
  const fromRight = selectRangeAnchor(split, additionRow, additionRow, WIDTH, THEME, 40, "new")!;
  expect(fromRight).toMatchObject({ start: 4, end: 4, side: "new", jumpLine: 4 });
  expect(fromRight.anchor).toEqual([{ line: 4, side: "new", sign: "+", code: "new-extra" }]);

  // A CONTEXT row is one unchanged line rendered in both columns, so commenting
  // it from the LEFT one is not a deletion: it must record the new-side number
  // it also has, and jump to ITSELF — not one line above (nearestNewLine scans
  // OUT of the range, which is only right when the range really is deletions).
  // bravo is old line 4 / new line 3, so a stale old-side answer is visible.
  const bravoLeft = selectableRowForLine(split, 4, "old");
  const fromContext = selectRangeAnchor(split, bravoLeft, bravoLeft, WIDTH, THEME, 40, "old")!;
  expect(fromContext).toMatchObject({ start: 3, end: 3, side: "new", jumpLine: 3 });
  expect(fromContext.anchor).toEqual([{ line: 3, side: "new", sign: " ", code: "bravo" }]);
  // Both columns of a context row answer identically — the row IS one line.
  const bravoRight = selectableRowForLine(split, 3, "new");
  expect(bravoRight).toBe(bravoLeft);
  expect(selectRangeAnchor(split, bravoRight, bravoRight, WIDTH, THEME, 40, "new")).toEqual(
    fromContext,
  );

  // A wholly deleted file has no new side to land on at all.
  const gone = pureDeletionGeometry("split");
  const goneFirst = firstSelectableRow(gone, "old");
  expect(
    selectRangeAnchor(gone, goneFirst, lastSelectableRow(gone, "old"), WIDTH, THEME, 40, "old")!
      .jumpLine,
  ).toBeNull();
});
