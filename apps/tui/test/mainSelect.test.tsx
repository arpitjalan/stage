/**
 * Main-pane select mode (v in a file view): a line cursor over the read
 * view — enter at the top visible line, v anchors a range, y yanks the
 * renderer-accurate text and exits, esc/q exit without quitting the app.
 * The mode isolates the key chain (footer switches with it), and only file
 * views are eligible.
 */

import { afterEach, expect, test } from "bun:test";
import { newDiffViewBudget, fileContentToDiffFiles } from "../src/core/diffs";
import { resolveTheme } from "../src/hunkdiff/opentui";
import {
  firstSelectableRow,
  selectGeometry,
  selectRangeText,
  selectableRowAtOffset,
  stepSelectableRow,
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

  await harness.press("v");
  await harness.waitForText("v anchor");
  await harness.press("q");
  await harness.waitForGone("v anchor");
  expect(harness.quitCalled()).toBe(false);
  expect(harness.screen()).toContain("zz.txt (file)");
});

test("v on a non-file view (commit) notices instead of entering", async () => {
  const repo = seedFileViewRepo();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press("4");
  await harness.waitForText("add zz");
  await harness.press("RETURN"); // focus the commit view
  await harness.waitForText("Author:");
  await harness.press("v");
  await harness.waitForText("select works in file views");
  // No mode entered: the main context still owns the footer.
  expect(harness.screen()).not.toContain("v anchor");
});

// ── unit: the yank text is what the screen shows (blank lines preserved) ──

test("selectRangeText yields the rendered lines, preserving blanks", () => {
  const theme = resolveTheme("github-dark-default", null);
  const budget = newDiffViewBudget();
  const file = fileContentToDiffFiles("t.ts", "alpha\n\n\tindented\nomega\n", budget)[0]!;
  const geometry = selectGeometry(file, theme, 80, false, "hints");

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
