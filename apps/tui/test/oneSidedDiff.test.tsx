/**
 * One-sided files in a SPLIT pane: a created or deleted file has no
 * counterpart column, so it renders stacked and full width instead of wrapping
 * its content into half a pane beside a blank one (hunkdiff resolveFileLayout).
 * Files with both sides are untouched, including in the same stream.
 */

import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  claimTempConfigHome,
  createFixtureRepo,
  launchApp,
  seedBasicRepo,
  type AppHarness,
} from "./harness";

let harness: AppHarness | null = null;
let restoreConfigHome: (() => void) | null = null;

afterEach(async () => {
  await harness?.dispose();
  harness = null;
  restoreConfigHome?.();
  restoreConfigHome = null;
});

// Longer than half the main pane at width 170, shorter than all of it: it fits
// on one row only if the file gets the whole width. A split render wraps it.
const ADDED_LINE = `export const CREATED = "${"created ".repeat(9)}";`;
const DELETED_LINE = `export const DOOMED = "${"doomed ".repeat(10)}";`;

/** A worktree holding all three shapes at once: created, deleted, modified. */
function seedOneSidedRepo() {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("gone.ts", `${DELETED_LINE}\nexport const TAIL = 1;\n`);
  repo.write("mod.ts", "export const KEPT = 1;\nOLDPHRASE\nexport const TAIL = 2;\n");
  repo.git("add -A");
  repo.git('commit -qm "seed one-sided fixtures"');
  fs.rmSync(path.join(repo.root, "gone.ts"));
  repo.write("mod.ts", "export const KEPT = 1;\nNEWPHRASE\nexport const TAIL = 2;\n");
  repo.write("fresh.ts", `${ADDED_LINE}\nexport const TAIL = 3;\n`);
  return repo;
}

test("a created file fills the pane in split layout; a deleted one does too", async () => {
  harness = await launchApp(seedOneSidedRepo(), { width: 170 });
  await harness.waitForText("[2] Files");
  await harness.press("2");

  // Rows sort tracked first, in path order: gone.ts, mod.ts, then untracked
  // fresh.ts — so each step below is one row, deterministically.

  // gone.ts (deleted): its lines must land unwrapped on ONE row each, and the
  // single gutter carries the OLD numbers it actually has.
  const deleted = await harness.waitForText(DELETED_LINE);
  expect(deleted).toContain("1 -  ");

  // mod.ts: the witness that this pane really IS split — without it the test
  // would pass on a stack pane, where nothing was ever wrong.
  await harness.press("j");
  const paired = await harness.waitForText("NEWPHRASE");
  expect(
    paired.split("\n").some((row) => row.includes("OLDPHRASE") && row.includes("NEWPHRASE")),
  ).toBe(true);

  // fresh.ts (untracked): every line is an addition, so the old column would be
  // blank down its whole length.
  await harness.press("j");
  await harness.waitForText(ADDED_LINE);
});

/** Short enough to fit the whole pane at width 96, too long for one column of
 *  a split at that width — the difference the collapse makes. */
const NARROW_LINE = 'export const NARROW = "needs about sixty columns";';

test("an EXPLICIT split collapses a one-sided file too, at a width auto would stack", async () => {
  restoreConfigHome = claimTempConfigHome("stage-one-sided-");
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("mod.ts", "export const KEPT = 1;\nOLDPHRASE\n");
  repo.git("add -A");
  repo.git('commit -qm "seed"');
  repo.write("mod.ts", "export const KEPT = 1;\nNEWPHRASE\n");
  repo.write("fresh.ts", `${NARROW_LINE}\n`);

  // Width 96: auto resolves to STACK here, so split can only come from the
  // setting — which is the case the rule must still collapse.
  harness = await launchApp(repo, { width: 96 });
  await harness.waitForText("[2] Files");
  await harness.press(";");
  await harness.waitForText("Settings");
  await harness.press("TAB"); // theme tab → options tab
  await harness.waitForText("Diff layout");
  await harness.press("l"); // auto → split
  await harness.waitForText("split");
  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");

  await harness.press("2");
  // The modified file (first row) proves the explicit split is in force here.
  const paired = await harness.waitForText("NEWPHRASE");
  expect(
    paired.split("\n").some((row) => row.includes("OLDPHRASE") && row.includes("NEWPHRASE")),
  ).toBe(true);
  // The created file collapses anyway: a hand-picked split asks for a
  // comparison, and there is nothing here to compare against.
  await harness.pressUntil("j", () => harness!.screen().includes("fresh.ts (new)"), "fresh.ts");
  await harness.waitForText(NARROW_LINE);
});

test("a two-sided file still splits, in the same stream as a one-sided one", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("mod.ts", "export const KEPT = 1;\nOLDPHRASE\n");
  repo.git("add -A");
  repo.git('commit -qm "seed"');
  repo.write("mod.ts", "export const KEPT = 1;\nNEWPHRASE\n");
  repo.write("fresh.ts", `${ADDED_LINE}\n`);
  repo.git("add -A");
  repo.git('commit -qm "one commit, both shapes"');

  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");
  await harness.press("4"); // commits
  await harness.waitForText("one commit, both shapes");
  await harness.press("0"); // focus the main pane's commit view

  // The created file is stacked: its long line survives on one row.
  await harness.waitForText(ADDED_LINE);
  // The modified file, in the SAME stream, still pairs its columns — the two
  // versions of the changed line share a row, which only split does.
  const paired = harness
    .screen()
    .split("\n")
    .some((row) => row.includes("OLDPHRASE") && row.includes("NEWPHRASE"));
  expect(paired).toBe(true);
});
