/**
 * The `v` file view: a sticky MODE on the files panel showing the WHOLE
 * file with its changes rendered in place (the HEAD→worktree diff at
 * full-file context — VS Code's inline view). j/k browses files once
 * toggled; v/esc leave. Untracked files render all-added; files with no
 * text diff (unborn HEAD, chmod-only) fall back to plain content with a
 * note; binary and oversized files degrade to messages.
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
  restoreConfigHome = claimTempConfigHome("chunk-fileview-");
});

afterEach(() => {
  harness?.dispose();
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

test("v toggles the file view: whole content, sticky across j/k, truthful footer", async () => {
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

  await harness.press("v");
  const fileFrame = await harness.waitForText("src/app.ts (file)");
  expect(fileFrame).toContain("const hotel = 1;"); // the WHOLE file…
  expect(fileFrame).toContain("const alpha = 1;"); // …WITH the change in place:
  expect(fileFrame).toContain("const alpha = 2;"); // old and new line both render
  expect(fileFrame).not.toContain("@@"); // hunk chrome hidden
  expect(fileFrame).toContain("v view diff"); // the footer flips with the mode

  // Sticky: moving the cursor keeps the mode for the next file.
  await harness.press("k");
  await harness.waitForText("README.md (file)");
  await harness.waitForText("# fixture edited");

  // v again: back to the diff (title drops the marker).
  await harness.press("v");
  await harness.waitForGone("README.md (file)");
  await harness.waitForText("v view file");
});

test("esc leaves the file view (after clearing a filter first)", async () => {
  const repo = seedEditedRepo();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText(".M src/app.ts");

  await harness.press("v");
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

  await harness.press("v");
  // Rows sort tracked first: README.md (deleted), src/app.ts, then bin.dat.
  await harness.waitForText("README.md (file)");
  await harness.waitForText("# fixture"); // the full deletion, rendered in place

  await harness.press("j");
  await harness.waitForText("src/app.ts (file)");
  // HEAD→worktree merges staged AND unstaged edits into one view, each once.
  const merged = await harness.waitForText("const alpha = 9;");
  expect(merged).toContain("const alpha = 1;"); // the removed line
  expect(merged).toContain("const zulu = 1;"); // the unstaged addition

  await harness.press("j");
  await harness.waitForText("bin.dat (file)");
  // Untracked binary: the synthesized patch has no renderable entry, so the
  // blob fallback answers — with the size, which the diff badge lacks.
  // (A TRACKED binary renders hunkdiff's "Binary file skipped" row instead.)
  await harness.waitForText("binary file (3 B)");
});

test("unborn HEAD: file view falls back to plain content with a note", async () => {
  const repo = createFixtureRepo(); // NO commits: `git diff HEAD` cannot resolve
  repo.write("first.ts", "const first = 1;\n");
  repo.git("add first.ts");
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("first.ts");

  await harness.press("v");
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

  await harness.press("v");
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
  await harness.press("v"); // selection restored onto app.ts's tree row
  await harness.waitForText("src/app.ts (file)");
  await harness.waitForText("const hotel = 1;");

  // The dir row still aggregates the DIFF — the mode is per file rows.
  await harness.clickText("▾  src/");
  const dirFrame = await harness.waitForText("UNSTAGED CHANGES");
  expect(dirFrame).not.toContain("src/ (file)");

  await harness.press("`"); // leave tree mode for cleanliness
  await harness.waitForText(".M src/app.ts");
});
