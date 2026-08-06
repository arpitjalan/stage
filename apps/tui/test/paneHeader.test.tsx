/**
 * The main pane's path row. A view whose TITLE already names the one file it
 * shows (`pathTitled`) renders no in-stream file header: the pane title sits
 * outside the scrollbox and never scrolls away, so a second copy of the same
 * path and the same +/- immediately below it is pure noise. What that header
 * carried has to survive somewhere, hence the two other halves asserted here —
 * the state suffix / rename arrow move INTO the title, and the per-side stats
 * onto the section labels (only where two sides can actually disagree).
 *
 * Multi-file views (a dir row, the working-tree overview) keep their headers:
 * there the header is the only thing naming each file.
 */

import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  createFixtureRepo,
  launchApp,
  seedBasicRepo,
  type AppHarness,
  type FixtureRepo,
} from "./harness";
import { resolveStageTheme } from "../src/ui/theme";

const THEME = resolveStageTheme("github-dark-default");

function sameColor(color: { toInts(): number[] }, hex: string): boolean {
  const [r = 0, g = 0, b = 0] = color.toInts();
  const parsed = hex.replace("#", "");
  return (
    Math.abs(r - parseInt(parsed.slice(0, 2), 16)) <= 2 &&
    Math.abs(g - parseInt(parsed.slice(2, 4), 16)) <= 2 &&
    Math.abs(b - parseInt(parsed.slice(4, 6), 16)) <= 2
  );
}

/** The span whose text STARTS with `label`, read off the captured frame. Not a
 *  substring match: "STAGED CHANGES" occurs inside "UNSTAGED CHANGES", so a
 *  contains-check silently returns the same span for both (rowBelow above
 *  carries the same warning). */
function spanFor(harness: AppHarness, label: string) {
  return harness.setup
    .captureSpans()
    .lines.flatMap((line) => line.spans)
    .find((span) => span.text.trimStart().startsWith(label));
}

let harness: AppHarness | null = null;

afterEach(async () => {
  await harness?.dispose();
  harness = null;
});

const EDITED_APP =
  ["const alpha = 2;", "const bravo = 1;", "const charlie = 1;", "const delta = 1;"]
    .concat(["const echo = 1;", "const foxtrot = 1;", "const golf = 1;", "const hotel = 1;"])
    .join("\n") + "\n";

function seedEditedRepo(): FixtureRepo {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("src/app.ts", EDITED_APP);
  return repo;
}

/** The frame line directly below the first row matching `pattern` — the row
 *  the suppressed file header used to occupy. A regex, not a substring, so
 *  "STAGED CHANGES" can be told apart from "UNSTAGED CHANGES". */
function rowBelow(frame: string, pattern: RegExp): string {
  const lines = frame.split("\n");
  const y = lines.findIndex((row) => pattern.test(row));
  return y === -1 ? "" : (lines[y + 1] ?? "");
}

test("a selected file names its path in the title only — no header row repeats it", async () => {
  const repo = seedEditedRepo();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText(".M src/app.ts"); // the only dirty entry: already selected
  const frame = await harness.waitForText("UNSTAGED CHANGES");

  // The pane title carries the path…
  const titleRow = frame.split("\n")[harness.locateText("UNSTAGED CHANGES").y - 1] ?? "";
  expect(titleRow).toContain("src/app.ts");
  // …and the diff starts immediately under the section label, with no second
  // copy of it in between.
  expect(rowBelow(frame, /UNSTAGED CHANGES/)).not.toContain("src/app.ts");
});

test("a dir row keeps the per-file headers — there the title names no single file", async () => {
  const repo = seedEditedRepo();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText(".M src/app.ts");
  await harness.press("`"); // tree mode
  await harness.waitForText("▾  src/");
  await harness.clickText("▾  src/");
  // "UNSTAGED CHANGES" is on screen ALREADY from the file view, so waiting on
  // it would return the stale frame — wait for the dir's own content instead:
  // a file header naming app.ts directly under the label.
  await harness.waitUntil(
    () => rowBelow(harness!.screen(), /UNSTAGED CHANGES/).includes("src/app.ts"),
    "the dir view's per-file header",
  );
  const frame = harness.screen();

  const titleRow = frame.split("\n")[harness.locateText("UNSTAGED CHANGES").y - 1] ?? "";
  expect(titleRow).toContain("src/"); // the DIR, not a file
  expect(titleRow).not.toContain("src/app.ts");
  // The stream names the file, because nothing else does.
  expect(rowBelow(frame, /UNSTAGED CHANGES/)).toContain("src/app.ts");

  await harness.press("`"); // leave tree mode for cleanliness
  await harness.waitForText(".M src/app.ts");
});

test("staged AND modified: each side's stats ride on its own section label", async () => {
  const repo = seedEditedRepo();
  repo.git("add src/app.ts"); // 1 changed line staged
  repo.write("src/app.ts", EDITED_APP + "const india = 1;\nconst juliet = 1;\n"); // +2 unstaged
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("MM src/app.ts");
  const frame = await harness.waitForText("STAGED CHANGES");

  // "STAGED CHANGES" is a substring of "UNSTAGED CHANGES" — match the labels
  // apart or the staged assertions read the unstaged row.
  const line = (pattern: RegExp) => frame.split("\n").find((row) => pattern.test(row)) ?? "";
  // The two sides differ, so the pane header's SUM cannot stand in for either.
  expect(line(/UNSTAGED CHANGES/)).toContain("+2");
  expect(line(/(?<!UN)STAGED CHANGES/)).toContain("+1");
  expect(line(/(?<!UN)STAGED CHANGES/)).toContain("-1");
  // Still exactly one path row: the title.
  expect(rowBelow(frame, /UNSTAGED CHANGES/)).not.toContain("src/app.ts");
  expect(rowBelow(frame, /(?<!UN)STAGED CHANGES/)).not.toContain("src/app.ts");
});

test("a lone section gets no label stats — they would restate the pane header", async () => {
  const repo = seedEditedRepo();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText(".M src/app.ts");
  const frame = await harness.waitForText("UNSTAGED CHANGES");

  const labelRow = frame.split("\n")[harness.locateText("UNSTAGED CHANGES").y] ?? "";
  expect(labelRow).not.toContain("+1");
  expect(labelRow).not.toContain("-1");
});

test("sides that disagree keep their headers — one title cannot say both", async () => {
  const repo = seedEditedRepo();
  repo.git("add src/app.ts");
  // A WORKTREE delete, not `git rm` — that would stage the deletion too and
  // leave one side, not two. Status MD: modified in the index, gone on disk.
  fs.rmSync(path.join(repo.root, "src/app.ts"));
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("MD src/app.ts");
  const frame = await harness.waitForText("UNSTAGED CHANGES");

  // The worktree copy is (deleted) and the index copy is not, so no single
  // title carries both. Suppressing the headers here would erase "(deleted)"
  // from the view entirely — the headers stay instead.
  expect(frame).toContain("src/app.ts (deleted)");
  expect(rowBelow(frame, /UNSTAGED CHANGES/)).toContain("src/app.ts");
});

test("a glob-magic filename keeps its headers — the pathspec matches siblings", async () => {
  const repo = createFixtureRepo();
  // `entry.path` reaches git as a PATHSPEC, so this name wildmatches its two
  // neighbours as well and the section really does hold three files. A title
  // naming one of them must not suppress the other two's headers.
  repo.write("a[bc].txt", "one\n");
  repo.write("ab.txt", "two\n");
  repo.write("ac.txt", "three\n");
  repo.git("add -A");
  repo.git('commit -qm "glob-magic names"');
  repo.write("a[bc].txt", "one edited\n");
  repo.write("ab.txt", "two edited\n");
  repo.write("ac.txt", "three edited\n");
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText(".M a[bc].txt"); // sorts first: '[' < 'b' < 'c'
  const frame = await harness.waitForText("UNSTAGED CHANGES");

  expect(rowBelow(frame, /UNSTAGED CHANGES/)).toContain("a[bc].txt");
  // The siblings the pathspec dragged in are named too, not left anonymous.
  expect(frame).toContain("ab.txt");
  expect(frame).toContain("ac.txt");
});

test("the header's state suffix survives in the title: deleted, untracked", async () => {
  const repo = seedEditedRepo();
  repo.git("rm -q --cached src/app.ts"); // app.ts becomes untracked
  repo.write("gone.txt", "x\n");
  repo.git("add gone.txt");
  repo.git('commit -qm "add gone.txt"');
  repo.git("rm -q gone.txt"); // …and gone.txt is deleted
  harness = await launchApp(repo, { width: 170 });

  await harness.waitForText("gone.txt");
  const deleted = await harness.waitForText("gone.txt (deleted)");
  expect(deleted).toContain("gone.txt (deleted)");

  // The untracked entry's suffix comes from the very same renderer helper the
  // header used, so it says whatever the header would have said.
  await harness.pressUntil(
    "j",
    () =>
      harness!.screen().includes("src/app.ts (new)") ||
      harness!.screen().includes("src/app.ts (untracked)"),
    "the untracked file's titled state suffix",
  );
});

test("the two section labels are coloured like the status panel's own counts", async () => {
  const repo = seedEditedRepo();
  repo.git("add -A");
  repo.write("src/app.ts", `${EDITED_APP}\nconst later = 2;\n`);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("UNSTAGED CHANGES");
  await harness.waitForText("STAGED CHANGES");

  // Read off the SPANS: the whole point of this is colour, and a character
  // frame is blind to it — the labels were identical grey before, and a
  // frame assertion passes just as happily when they still are.
  const unstaged = spanFor(harness, "UNSTAGED CHANGES");
  const staged = spanFor(harness, "STAGED CHANGES");
  expect(unstaged).toBeDefined();
  expect(staged).toBeDefined();
  // The same vocabulary SidePanels spends on "N staged" / "N changed".
  expect(sameColor(staged!.fg, THEME.added)).toBe(true);
  expect(sameColor(unstaged!.fg, THEME.modified)).toBe(true);
  // …and specifically NOT each other's, which is the state this replaced.
  expect(sameColor(unstaged!.fg, THEME.added)).toBe(false);
});
