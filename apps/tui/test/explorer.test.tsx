/**
 * The Explorer WINDOW (E): the whole sidebar swaps to one full-height repo tree
 * (VS Code's activity-bar model). Dirs start collapsed; changed files keep
 * their status decorations; selecting a file shows its CONTENT by default
 * (v flips a changed file to the compact diff); 1-5 jump back to the git
 * panels; `/` filtering flattens to full paths.
 */

import { afterEach, expect, test } from "bun:test";
import { createFixtureRepo, launchApp, seedBasicRepo, type AppHarness } from "./harness";

let harness: AppHarness | null = null;

afterEach(async () => {
  await harness?.dispose();
  harness = null;
});

/** Committed README.md + src/app.ts; src/app.ts modified, docs/notes.md new. */
function seedExplorerRepo() {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("src/app.ts", "const alpha = 2;\n");
  repo.write("docs/notes.md", "# notes\n");
  return repo;
}

test("E swaps the sidebar to the full-height explorer; 2 swaps back", async () => {
  const repo = seedExplorerRepo();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText(".M src/app.ts"); // DATA loaded, not just chrome

  await harness.press("E");
  const explorer = await harness.waitForText("▸  docs/");
  // The git panels are gone — the explorer owns the whole sidebar. Its title
  // carries no jump badge any more: the strip owns the key.
  expect(explorer).not.toContain("[6]");
  expect(explorer).not.toContain("[2] Files");
  expect(explorer).not.toContain("[4] Commits");
  // Top-level dirs start COLLAPSED; root files show; changed files decorated.
  expect(explorer).toContain("▸  src/");
  expect(explorer).toContain("   README.md"); // clean: no status codes
  // The footer names the way back and the view cycle's NEXT state.
  expect(explorer).toContain("1-5 git panels");
  expect(explorer).toContain("v view changes");

  // The CLEAN README (last row) shows its content, without the fallback note.
  await harness.press(">");
  await harness.waitForText("README.md (file)");
  await harness.waitForText("# fixture");
  expect(harness.screen()).not.toContain("no text diff against HEAD");

  await harness.press("2");
  const git = await harness.waitForText("[2] Files");
  expect(git).not.toContain("▸  docs/"); // the explorer's rows are gone
});

test("enter expands/collapses dirs; a changed file shows changes in place; v flips to diff", async () => {
  const repo = seedExplorerRepo();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press("E");
  await harness.waitForText("▸  src/"); // data-dependent: rows are live
  // Rows: docs/(0), src/(1), README.md(2). Expand src/.
  await harness.press("j");
  await harness.press("RETURN");
  await harness.waitForText("▾  src/");
  const expanded = await harness.waitForText(".M app.ts"); // decorated, basename
  expect(expanded).toContain("▸  docs/"); // sibling stays folded

  // Select app.ts: HINTS by default — this fixture's worktree file IS one
  // line (the other seven are deletions), so hints shows exactly that line,
  // decorated; the deleted lines hide behind the gutter mark.
  await harness.press("j");
  await harness.waitForText("src/app.ts (file)");
  const hintsView = await harness.waitForText("const alpha = 2;");
  expect(hintsView).not.toContain("const alpha = 1;"); // hidden in hints
  expect(hintsView).not.toContain("const hotel = 1;"); // deleted → hidden too
  expect(hintsView).toContain("▎");

  // v: IN-PLACE — the deleted lines render as red rows.
  await harness.press("v", { ctrl: true });
  await harness.waitForText("const alpha = 1;");
  expect(harness.screen()).toContain("const hotel = 1;");
  await harness.press("v", { ctrl: true });
  await harness.waitForGone("src/app.ts (file)");
  const diff = await harness.waitForText("UNSTAGED CHANGES");
  expect(diff).toContain("v view file");
  await harness.press("v", { ctrl: true }); // full cycle: back to hints
  await harness.waitForText("src/app.ts (file)");

  // Enter on the expanded src/ folds it again.
  await harness.press("k");
  await harness.press("RETURN");
  await harness.waitForText("▸  src/");
  await harness.waitForGone(".M app.ts");
});

test("explorer `/` filter flattens to full paths and narrows", async () => {
  const repo = seedExplorerRepo();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press("E");
  await harness.waitForText("▸  src/");
  await harness.press("/");
  await harness.type("notes");
  const narrowed = await harness.waitForText("docs/notes.md"); // flat full path
  expect(narrowed).toContain("1/1");

  await harness.press("ESCAPE"); // clear the filter (editing)
  await harness.waitForText("▸  src/"); // tree restored
});

test("mid-merge, the conflict continue/abort hints survive in the explorer footer", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.git("checkout -qb side");
  repo.write("README.md", "side\n");
  repo.git('commit -qam "side"');
  repo.git("checkout -q main");
  repo.write("README.md", "main\n");
  repo.git('commit -qam "main"');
  try {
    repo.git("merge side");
  } catch {
    // conflict expected
  }
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("UU");

  await harness.press("E");
  const explorer = await harness.waitForText("UU README.md");
  // The Status panel (with its operation banner) is off screen, but the
  // conflict context still owns the footer — the way out stays visible.
  expect(explorer).toContain("m merge/rebase options");
  expect(explorer).toContain("UU README.md"); // and the conflict is decorated
});

test("= unfolds the whole explorer tree, - folds it back", async () => {
  const repo = seedExplorerRepo();
  repo.write("src/ui/panel.ts", "export const p = 1;\n");
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText(".M src/app.ts");
  await harness.press("E");
  await harness.waitForText("▸  src/");

  // Default-collapsed is the explorer's whole point, so = is the only way to
  // see every level without walking it dir by dir.
  await harness.press("=");
  const unfolded = await harness.waitForText("▾  src/");
  expect(unfolded).toContain("▾  ui/");
  expect(unfolded).toContain("panel.ts");
  expect(unfolded).toContain("▾  docs/");

  await harness.press("-");
  const folded = await harness.waitForText("▸  src/");
  expect(folded).toContain("▸  docs/");
  expect(folded).not.toContain("panel.ts");
});
