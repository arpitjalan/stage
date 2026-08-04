/**
 * The `v` cycle on the files panel: compact diff → HINTS file view (whole
 * file, deletions hidden behind gutter decorations — VS Code editor style)
 * → IN-PLACE file view (whole file, changes rendered as diff rows) → back.
 * esc returns to the compact diff. Untracked files render all-added; files
 * with no text diff fall back to plain content with a note; binary and
 * oversized files degrade to messages; a fully deleted file forces the
 * in-place style (hints would hide every row).
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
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
let restoreConfigHome: () => void;

// The tree toggle persists config; keep it out of the real ~/.config.
beforeEach(() => {
  restoreConfigHome = claimTempConfigHome("stage-fileview-");
});

afterEach(async () => {
  await harness?.dispose();
  harness = null;
  restoreConfigHome();
});

/** seedBasicRepo's src/app.ts (8 const lines) with line 1 edited: the diff
 *  shows ~4 context lines, so "const hotel" (line 8) is file-view-only. */
function seedEditedRepo() {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write(
    "src/app.ts",
    ["const alpha = 2;", "const bravo = 1;", "const charlie = 1;", "const delta = 1;"]
      .concat(["const echo = 1;", "const foxtrot = 1;", "const golf = 1;", "const hotel = 1;"])
      .join("\n") + "\n",
  );
  return repo;
}

test("v cycles diff → hints → in-place → diff, sticky across j/k, truthful footer", async () => {
  const repo = seedEditedRepo();
  repo.write("README.md", "# fixture edited\n");
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText(".M src/app.ts");

  // Diff view first (row 1 = README.md; row 2 = src/app.ts).
  await harness.press("j");
  await harness.waitForText("2/2");
  const diffFrame = await harness.waitForText("const alpha");
  expect(diffFrame).not.toContain("const hotel"); // outside the diff context
  expect(diffFrame).toContain("v view file");

  // v #1: HINTS — the whole file as an editor; the deleted line is GONE,
  // the changed line carries a gutter bar instead of a diff row.
  await harness.press("v", { ctrl: true });
  const hints = await harness.waitForText("src/app.ts (file)");
  expect(hints).toContain("const hotel = 1;"); // the WHOLE file
  expect(hints).toContain("const alpha = 2;");
  expect(hints).not.toContain("const alpha = 1;"); // deletions hidden
  expect(hints).toContain("▎"); // the gutter decoration
  expect(hints).not.toContain("@@");
  expect(hints).toContain("v view changes"); // footer names the NEXT state

  // v #2: IN-PLACE — old and new line both render as diff rows.
  await harness.press("v", { ctrl: true });
  const inPlace = await harness.waitForText("const alpha = 1;");
  expect(inPlace).toContain("const alpha = 2;");
  expect(inPlace).toContain("v view diff");

  // Sticky: moving the cursor keeps the mode for the next file.
  await harness.press("k");
  await harness.waitForText("README.md (file)");
  await harness.waitForText("# fixture edited");

  // v #3: back to the compact diff (title drops the marker).
  await harness.press("v", { ctrl: true });
  await harness.waitForGone("README.md (file)");
  await harness.waitForText("v view file");
});

test("esc leaves the file view (after clearing a filter first)", async () => {
  const repo = seedEditedRepo();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText(".M src/app.ts");

  await harness.press("v", { ctrl: true });
  await harness.waitForText("src/app.ts (file)");
  await harness.press("ESCAPE");
  await harness.waitForGone("src/app.ts (file)");
});

test("deleted, binary, and staged-only files render truthfully in file view", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  fs.writeFileSync(path.join(repo.root, "bin.dat"), Buffer.from([0x00, 0x01, 0x02]));
  repo.git("rm -q README.md"); // deleted from worktree AND index
  repo.write("src/app.ts", "const alpha = 9;\n");
  repo.git("add src/app.ts"); // staged edit…
  repo.write("src/app.ts", "const alpha = 9;\nconst zulu = 1;\n"); // …plus an unstaged one
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("bin.dat");

  await harness.press("v", { ctrl: true }); // hints — but a DELETED file forces in-place
  // Rows sort tracked first: README.md (deleted), src/app.ts, then bin.dat.
  await harness.waitForText("README.md (file)");
  const deleted = await harness.waitForText("# fixture"); // the full deletion, in place
  // The single gutter carries the side the file HAS. A deleted file has no new
  // side, so the file view's own new-side rule would print a blank number
  // column down the whole screen (review-caught).
  expect(deleted).toContain("1 -  # fixture");

  await harness.press("j");
  await harness.waitForText("src/app.ts (file)");
  // HEAD→worktree merges staged AND unstaged edits into one view; in hints
  // the removed line hides behind its gutter mark.
  const merged = await harness.waitForText("const alpha = 9;");
  expect(merged).not.toContain("const alpha = 1;"); // hidden in hints
  expect(merged).toContain("const zulu = 1;"); // the unstaged addition

  await harness.press("j");
  await harness.waitForText("bin.dat (file)");
  // Untracked binary: the synthesized patch has no renderable entry, so the
  // blob fallback answers — with the size, which the diff badge lacks.
  // (A TRACKED binary renders hunkdiff's "Binary file skipped" row instead.)
  await harness.waitForText("binary file (3 B)");
});

test("a file emptied to zero bytes forces in-place (hints would render a blank pane)", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("src/app.ts", ""); // tracked, emptied: diffs as MODIFIED, all deletions
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText(".M src/app.ts");

  await harness.press("v", { ctrl: true }); // hints — but nothing would survive the transform
  await harness.waitForText("src/app.ts (file)");
  // The deletions render in place instead of an empty pane.
  await harness.waitForText("const alpha = 1;");
  await harness.waitForText("const hotel = 1;");
});

test("hint gutter signs carry their own colors (added green, wedge red)", async () => {
  const repo = seedEditedRepo();
  repo.write(
    "src/app.ts",
    ["const alpha = 1;", "const added = 9;", "const bravo = 1;", "const charlie = 1;"]
      .concat(["const delta = 1;", "const echo = 1;", "const foxtrot = 1;", "const hotel = 1;"])
      .join("\n") + "\n",
  ); // pure ADDITION line 2 + golf deleted → a green bar and a red wedge
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText(".M src/app.ts");

  await harness.press("v", { ctrl: true });
  await harness.waitForText("src/app.ts (file)"); // hints view landed…
  await harness.waitForText("▎"); // …with its gutter decoration painted
  const frame = harness.setup.captureSpans();
  const signSpans = frame.lines.flatMap((line) =>
    line.spans.filter((span) => span.text.includes("▎") || span.text.includes("◂")),
  );
  expect(signSpans.length).toBeGreaterThan(0);
  for (const span of signSpans) {
    const [r, g, b] = span.fg.toInts();
    if (span.text.includes("▎")) {
      expect(g).toBeGreaterThan(r); // green-ish added bar, not gutter grey
    } else {
      expect(r).toBeGreaterThan(g); // red-ish deletion wedge
    }
    expect(Math.max(r, g, b) - Math.min(r, g, b)).toBeGreaterThan(30); // not grey
  }
});

test("unborn HEAD: file view falls back to plain content with a note", async () => {
  const repo = createFixtureRepo(); // NO commits: `git diff HEAD` cannot resolve
  repo.write("first.ts", "const first = 1;\n");
  repo.git("add first.ts");
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("first.ts");

  await harness.press("v", { ctrl: true });
  await harness.waitForText("first.ts (file)");
  await harness.waitForText("const first = 1;");
  await harness.waitForText("no text diff against HEAD — showing file content");
});

test("a mode-only change (chmod) shows the file content, not 'no textual hunks'", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  fs.chmodSync(path.join(repo.root, "README.md"), 0o755); // content equals HEAD
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("README.md");

  await harness.press("v", { ctrl: true });
  await harness.waitForText("README.md (file)");
  // The chmod diff is a hunk-less FILE entry (length 1, no hunks) — the
  // content fallback must fire anyway.
  await harness.waitForText("# fixture");
  await harness.waitForText("no text diff against HEAD — showing file content");
  expect(harness.screen()).not.toContain("No textual hunks");
});

test("tree mode: file rows honor the mode, dir rows keep their aggregate diff", async () => {
  const repo = seedEditedRepo();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText(".M src/app.ts");

  await harness.press("`");
  await harness.waitForText("▾  src/");
  await harness.press("v", { ctrl: true }); // selection restored onto app.ts's tree row
  await harness.waitForText("src/app.ts (file)");
  await harness.waitForText("const hotel = 1;");

  // The dir row still aggregates the DIFF — the mode is per file rows.
  await harness.clickText("▾  src/");
  const dirFrame = await harness.waitForText("UNSTAGED CHANGES");
  expect(dirFrame).not.toContain("src/ (file)");

  await harness.press("`"); // leave tree mode for cleanliness
  await harness.waitForText(".M src/app.ts");
});
