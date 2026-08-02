/**
 * The Explorer WINDOW (E): the whole sidebar swaps to one full-height repo tree
 * (VS Code's activity-bar model). Dirs start collapsed; changed files keep
 * their status decorations; selecting a file shows its CONTENT by default
 * (v flips a changed file to the compact diff); 1-5 jump back to the git
 * panels; `/` filtering flattens to full paths.
 */

import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFixtureRepo, launchApp, seedBasicRepo, sidebarOf, type AppHarness } from "./harness";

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
  expect(sidebarOf(folded)).not.toContain("panel.ts");
});

test("l unfolds then descends, h folds, and h from inside walks out to the parent", async () => {
  const repo = seedExplorerRepo();
  repo.write("src/ui/panel.ts", "export const p = 1;\n");
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText(".M src/app.ts");
  await harness.press("E");
  await harness.waitForText("▸  src/");
  // The footer teaches the pair (h/l is new; -/= stay help-only).
  expect(harness.screen()).toContain("h/l fold");

  // Rows: docs/(0), src/(1), README.md(2). l on a FOLDED dir opens it under
  // the cursor — the row does not move, so its children appear below.
  await harness.press("j");
  await harness.press("l");
  const opened = await harness.waitForText("▾  src/");
  expect(opened).toContain("▸  ui/");
  expect(opened).toContain(".M app.ts");
  expect(opened).toContain("▸  docs/"); // the sibling is untouched

  // l again DESCENDS (the dir is already open) and the next l opens ui/, so
  // three presses walk src/ui/ open without changing keys.
  await harness.press("l");
  await harness.press("l");
  const deep = await harness.waitForText("▾  ui/");
  expect(deep).toContain("panel.ts");

  // h folds the dir under the cursor… Sidebar-scoped, and asserted rather than
  // waited on: the cursor now sits on ui/, so the main pane builds that
  // DIRECTORY's aggregate, which names panel.ts again — a whole-frame
  // waitForGone passed only while that build was still in flight.
  await harness.press("h");
  await harness.waitForText("▸  ui/");
  expect(harness.sidebar()).not.toContain("panel.ts");

  // …and from an already-folded row it walks OUT: the cursor lands on src/ and
  // folds it, which is the gesture enter cannot express.
  await harness.press("h");
  await harness.waitForText("▸  src/");
  expect(harness.sidebar()).not.toContain(".M app.ts");

  // At the top level there is nothing left to fold — h is inert, not a crash.
  await harness.press("h");
  expect(await harness.waitForText("▸  src/")).toContain("▸  docs/");

  // The same walk-out from a FILE row (the common case): open src/, step onto
  // app.ts, and h folds the dir holding it.
  await harness.press("l");
  await harness.waitForText("▾  src/");
  await harness.press("j"); // ui/
  await harness.press("j"); // app.ts
  await harness.waitForText("src/app.ts (file)");
  await harness.press("h");
  await harness.waitForText("▸  src/");
  await harness.waitForGone(".M app.ts");
});

test("←/→ mirror h/l (they were inert here: the explorer is a window, not a panel slot)", async () => {
  const repo = seedExplorerRepo();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText(".M src/app.ts");
  await harness.press("E");
  await harness.waitForText("▸  src/");

  await harness.press("j");
  await harness.press("ARROW_RIGHT");
  expect(await harness.waitForText("▾  src/")).toContain(".M app.ts");
  await harness.press("ARROW_LEFT");
  await harness.waitForText("▸  src/");
  await harness.waitForGone(".M app.ts");
  // The git panels are still off screen: neither arrow cycled anything.
  expect(harness.screen()).not.toContain("[2] Files");
});

test("l on a file focuses the main pane, like enter", async () => {
  const repo = seedExplorerRepo();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText(".M src/app.ts");
  await harness.press("E");
  await harness.waitForText("▸  src/");

  await harness.press(">"); // README.md, the last row
  await harness.waitForText("README.md (file)");
  await harness.press("l");
  // Focus moved: the main pane's own bindings own the footer now…
  await harness.waitForText("esc back");
  // …and behaviourally — j now SCROLLS the view instead of moving the tree
  // cursor, which no notice on screen could fake.
  await harness.press("j");
  expect(harness.screen()).toContain("README.md (file)"); // still README, not the row below
  await harness.press("h"); // back to the panel: h is the main pane's own "back"
  await harness.waitForText("h/l fold");
});

/**
 * A fake editor recording its argv, installed as repo-local core.editor (the
 * top of the guess chain, so ambient $EDITOR cannot interfere). Both files live
 * OUTSIDE the repo so they never appear as untracked rows. Returns the marker
 * path and a reader; the caller registers the cleanup.
 */
function fakeEditor(repo: ReturnType<typeof createFixtureRepo>) {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "stage-explorer-editor-"));
  const marker = path.join(outside, "editor-args.txt");
  const fake = path.join(outside, "fake-editor.sh");
  fs.writeFileSync(fake, `#!/bin/sh\necho "$@" > ${JSON.stringify(marker)}\n`);
  fs.chmodSync(fake, 0o755);
  repo.git(`config core.editor ${JSON.stringify(fake)}`);
  return {
    dir: outside,
    // The handler resolves the editor asynchronously (a real `git config`
    // spawn), so poll instead of trusting one settled frame.
    argv: async (expected?: string) => {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (fs.existsSync(marker)) {
          const seen = fs.readFileSync(marker, "utf8").trim();
          if (expected === undefined || seen === expected) {
            return seen;
          }
        }
        await Bun.sleep(20);
      }
      return fs.existsSync(marker) ? fs.readFileSync(marker, "utf8").trim() : "<not spawned>";
    },
  };
}

test("e edits a CLEAN file — the files panel lists only changed ones", async () => {
  const repo = seedExplorerRepo();
  const editor = fakeEditor(repo);
  try {
    harness = await launchApp(repo, { width: 170 });
    await harness.waitForText(".M src/app.ts");
    await harness.press("E");
    await harness.waitForText("▸  src/");

    await harness.press(">"); // README.md: committed, unmodified, invisible to [2]
    await harness.waitForText("README.md (file)");
    await harness.press("e");
    expect(await editor.argv("-- README.md")).toBe("-- README.md");
  } finally {
    fs.rmSync(editor.dir, { recursive: true, force: true });
  }
});

test("e refuses inside a revision lens: the worktree file is not what is on screen", async () => {
  const repo = seedExplorerRepo();
  // The fake editor is the POINT here: without it, a regression that only
  // notices and forgets to return spawns the developer's real $EDITOR inside
  // `bun test` (guessEditorCommand falls back to vi, suspend and all).
  const editor = fakeEditor(repo);
  try {
    harness = await launchApp(repo, { width: 170 });
    await harness.waitForText(".M src/app.ts");

    await harness.press("4"); // commits
    await harness.waitForText("[4] Commits");
    await harness.press("u", { shift: true }); // browse the tree at that commit
    await harness.waitForText("▸  src/");

    await harness.press(">"); // README.md as of the commit
    await harness.waitForText("README.md");
    await harness.press("e");
    await harness.waitForText("— esc back to the worktree");
    // The refusal RETURNED: nothing was spawned on the worktree copy.
    expect(await editor.argv()).toBe("<not spawned>");
  } finally {
    fs.rmSync(editor.dir, { recursive: true, force: true });
  }
});

test("batched fold keys act on the row the cursor is on NOW, not last render's", async () => {
  // Key repeat delivers several keys in ONE input chunk, so they dispatch in
  // one React tick. `type` reproduces that exactly; `press` settles between
  // keys and cannot see the bug.
  const repo = seedExplorerRepo();
  repo.write("src/ui/panel.ts", "export const p = 1;\n");
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText(".M src/app.ts");
  await harness.press("E");
  await harness.waitForText("▸  src/");

  // Rows: docs/ src/ ui/ panel.ts app.ts README.md, cursor back on src/.
  await harness.press("j");
  await harness.press("l");
  await harness.press("l");
  await harness.press("l");
  await harness.waitForText("▾  ui/");
  await harness.press("k");

  // j steps onto ui/, h must fold UI — not src/, the row j moved off.
  await harness.type("jh");
  const folded = await harness.waitForText("▸  ui/");
  expect(folded).toContain("▾  src/"); // the parent stayed open
  expect(folded).toContain(".M app.ts"); // …so its other child is still on screen

  // Batched h h walks OUT twice instead of re-toggling one stale row: ui/ is
  // already folded, so the first h folds src/ and the second finds no parent.
  await harness.type("hh");
  const out = await harness.waitForText("▸  src/");
  expect(out).toContain("▸  docs/");
  // Sidebar-scoped: the cursor rests on src/, so the main pane lists that
  // directory's files — app.ts among them — however folded the tree is.
  expect(sidebarOf(out)).not.toContain("app.ts"); // src/ really folded, not reopened
});

test("batched l does not expand a dir and then descend past it", async () => {
  const repo = seedExplorerRepo();
  repo.write("src/ui/panel.ts", "export const p = 1;\n");
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText(".M src/app.ts");
  await harness.press("E");
  await harness.waitForText("▸  src/");

  // "jll": j onto src/, l expands it, the second l may only descend INTO it.
  // Reading the row's stale `collapsed` flag instead of the live fold state
  // re-ran the descend branch against the pre-expand rows and skipped the
  // cursor clean past the subtree onto app.ts.
  await harness.type("jll");
  const opened = await harness.waitForText("▾  src/");
  expect(opened).not.toContain("src/app.ts (file)"); // the cursor never left src/

  // And the walk still works from there, one settled key at a time.
  await harness.press("l"); // descend to ui/
  await harness.press("l"); // expand it
  await harness.waitForText("▾  ui/");
});
