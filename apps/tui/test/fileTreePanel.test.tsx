/**
 * Files-panel tree view: ` toggles tree/flat (persisted), enter and clicks
 * expand/collapse dirs, space stages a whole directory, a selected dir
 * aggregates its diff in the main pane, `/` filtering flattens, and the
 * selection keeps its identity across the toggle.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import { configPath, flushConfigWrites } from "../src/core/config";
import {
  claimTempConfigHome,
  createFixtureRepo,
  launchApp,
  seedBasicRepo,
  type AppHarness,
} from "./harness";

let harness: AppHarness | null = null;
let restoreConfigHome: () => void;

beforeEach(() => {
  restoreConfigHome = claimTempConfigHome("stage-tree-");
});

afterEach(async () => {
  await harness?.dispose();
  harness = null;
  restoreConfigHome();
});

// Drain the fire-and-forget save chain first: the UI paints its notice from
// React state before the write lands, so a bare read races it under load
// (see the settings.test.tsx copy of this helper).
const savedConfig = async () => {
  await flushConfigWrites();
  return fs.existsSync(configPath()) ? JSON.parse(fs.readFileSync(configPath(), "utf8")) : {};
};

/** src/app.ts modified; src/ui/panel.ts + docs/notes.md untracked. */
function seedNestedRepo() {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("src/app.ts", "const alpha = 2;\n");
  repo.write("src/ui/panel.ts", "export const p = 1;\n");
  repo.write("docs/notes.md", "# notes\n");
  return repo;
}

test("backtick toggles tree view, persists, and the selection keeps its file", async () => {
  const repo = seedNestedRepo();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("src/app.ts"); // flat rows: full paths

  // Flat row 0 is src/app.ts (tracked changes sort before untracked).
  await harness.press("`");
  const tree = await harness.waitForText("▾  src/");
  // Dirs first (alphabetical), then files; basenames with the status codes
  // indented ALONG with them, lazygit-style ("  .M app.ts" at depth 1 — the
  // main pane still titles the full path).
  expect(tree).toContain("▾  docs/");
  expect(tree).toContain("▾  ui/");
  expect(tree).toContain("  .M app.ts");
  expect(tree).not.toContain(".M src/app.ts");
  expect((await savedConfig()).gui?.showFileTree).toBe(true);

  // Selection identity survived the toggle: still on src/app.ts, and enter
  // still opens the staging editor for it (the row carries the entry).
  await harness.press("RETURN");
  await harness.waitForText("Staging: src/app.ts");
  await harness.press("ESCAPE");
  await harness.waitForGone("Staging: src/app.ts");

  // Toggle back: flat full paths return and the preference persists off.
  await harness.press("`");
  await harness.waitForText(".M src/app.ts");
  expect((await savedConfig()).gui?.showFileTree).toBe(false);
});

test("enter collapses/expands a dir; space stages exactly its descendants", async () => {
  const repo = seedNestedRepo();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("src/app.ts");

  await harness.press("`");
  await harness.waitForText("▾  src/");
  // 6 rows: docs/, notes.md, src/, ui/, panel.ts, app.ts.
  await harness.waitForText("6/6"); // selection restored to app.ts (last row)

  // Click the src dir row: selects it AND collapses (the VS Code gesture).
  await harness.clickText("▾  src/");
  await harness.waitForText("3/3"); // docs/, notes.md, src/ — subtree folded
  expect(harness.screen()).toContain("▸  src/");

  // Space on the collapsed dir stages everything under it — and nothing else.
  await harness.press(" ");
  await harness.waitForText("2 staged");
  const porcelain = repo.git("status --porcelain");
  expect(porcelain).toContain("M  src/app.ts");
  expect(porcelain).toContain("A  src/ui/panel.ts");
  expect(porcelain).toContain("?? docs/"); // untouched (porcelain v1 folds untracked dirs)

  // Enter on the dir row expands it again.
  await harness.press("RETURN");
  await harness.waitForText("▾  src/");
  await harness.waitForText("/6");
});

test("space on a dir skips conflicted files; d on a dir is refused with a notice", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  // Conflict INSIDE a directory: both branches edit src/app.ts.
  repo.git("checkout -qb side");
  repo.write("src/app.ts", "side\n");
  repo.git('commit -qam "side"');
  repo.git("checkout -q main");
  repo.write("src/app.ts", "main\n");
  repo.git('commit -qam "main"');
  try {
    repo.git("merge side");
  } catch {
    // conflict expected
  }
  repo.write("src/extra.ts", "x\n"); // a stageable sibling
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("UU");

  await harness.press("`");
  await harness.waitForText("▾  src/");
  await harness.clickText("▾  src/"); // select + collapse the dir
  await harness.waitForText("▸  src/");

  // Space stages the sibling but must NOT `git add` the conflicted file
  // (that would silently mark it resolved, markers and all).
  await harness.press(" ");
  await harness.waitForText("staged 1 file in directory", 150);
  const porcelain = repo.git("status --porcelain");
  expect(porcelain).toContain("UU src/app.ts"); // still conflicted
  expect(porcelain).toContain("A  src/extra.ts");

  // d on a dir row: refused with feedback, nothing discarded.
  await harness.press("d");
  await harness.waitForText("select a file to discard", 150);
  expect(repo.git("status --porcelain")).toContain("UU src/app.ts");
});

test("a selected dir shows its aggregate diff; `/` filtering flattens the rows", async () => {
  const repo = seedNestedRepo();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("src/app.ts");

  await harness.press("`");
  await harness.waitForText("▾  docs/");
  await harness.clickText("▾  docs/");
  // The main pane aggregates the dir's changes (docs/ has one untracked file).
  await harness.waitForText("# notes");

  // Filtering suspends the tree: rows flatten to full matching paths.
  // (Open the filter FIRST — the panel input takes focus a render later,
  // so the query cannot ride in the same batch as the "/".)
  await harness.press("/");
  await harness.type("panel");
  const narrowed = await harness.waitForText("src/ui/panel.ts");
  expect(narrowed).toContain("1/1");
  expect(narrowed).not.toContain("▾");

  // Clearing the filter restores the tree. ("/panel" itself is useless as a
  // gone-needle — it is a substring of the src/ui/panel.ts pane title.)
  await harness.press("ESCAPE");
  await harness.waitForGone("1/1");
  await harness.waitForText("▾  src/");
});

test("- folds every dir at once and = unfolds them again", async () => {
  const repo = seedNestedRepo();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("src/app.ts");
  await harness.press("`");
  await harness.waitForText("▾  src/");

  await harness.press("-");
  const folded = await harness.waitForText("▸  src/");
  expect(folded).toContain("▸  docs/");
  // Nested dirs fold too, not just the top level: expanding src/ again must
  // reveal a COLLAPSED ui/, never a subtree that stayed open underneath.
  await harness.press("RETURN");
  const reopened = await harness.waitForText("▾  src/");
  expect(reopened).toContain("▸  ui/");

  await harness.press("=");
  const unfolded = await harness.waitForText("▾  ui/");
  expect(unfolded).toContain("▾  docs/");
});
