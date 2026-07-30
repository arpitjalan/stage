/**
 * TUI flow tests: the stash panel, staging-editor depth, conflict continue, conflicting history edits, and staging yank.
 * Split from flows.test.tsx (same harness contract: real keys in, real
 * frames + git out); the shared afterEach boilerplate repeats per file.
 */

import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  createFixtureRepo,
  launchApp,
  seedBasicRepo,
  seedCommit,
  seedMergeConflict,
  type AppHarness,
} from "./harness";

let harness: AppHarness | null = null;

afterEach(async () => {
  await harness?.dispose();
  harness = null;
  // Tests that pin the no-engine path set this; never leak it forward.
  delete process.env["STAGE_NO_FFF"];
});

describe("stash panel", () => {
  test("stash → apply → drop round trip", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("src/app.ts", "changed content\n");
    harness = await launchApp(repo);
    await harness.waitForText("src/app.ts");

    // s opens the stash modal; empty message is allowed.
    await harness.press("s");
    await harness.waitForText("Stash all changes");
    await harness.press("RETURN");
    await harness.waitForText("stashed working tree");
    expect(repo.git("stash list")).toContain("stash@{0}");
    expect(repo.git("status --porcelain").trim()).toBe("");

    await harness.press("5");
    await harness.press(" "); // lazygit's stash apply
    await harness.waitForText("applied stash@{0}");
    expect(repo.git("status --porcelain")).toContain("src/app.ts");

    await harness.press("d");
    await harness.waitForText("Drop stash?");
    await harness.press("y");
    await harness.waitForText("dropped stash@{0}");
    expect(repo.git("stash list").trim()).toBe("");
  });
});

describe("staging editor depth", () => {
  test("line-level: staging only the second added line", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const original = fs.readFileSync(path.join(repo.root, "src/app.ts"), "utf8");
    repo.write("src/app.ts", original + "const extraOne = 1;\nconst extraTwo = 2;\n");
    harness = await launchApp(repo);
    await harness.waitForText("src/app.ts");

    await harness.press("RETURN");
    await harness.waitForText("Staging: src/app.ts");
    await harness.press(">"); // last row = the second added line
    await harness.press(" ");

    // Poll the real index until the apply lands.
    let staged = "";
    for (let attempt = 0; attempt < 80; attempt += 1) {
      try {
        staged = repo.git("show :src/app.ts");
        if (staged.includes("extraTwo")) {
          break;
        }
      } catch {
        // not in index yet
      }
      await Bun.sleep(25);
    }
    expect(staged).toContain("extraTwo");
    expect(staged).not.toContain("extraOne");
    // The editor stays open on the unstaged side (extraOne remains unstaged).
    await harness.waitForText("Staging: src/app.ts");
  });

  test("tab reports when the other side is empty", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("src/app.ts", "completely new content\n");
    harness = await launchApp(repo);
    await harness.waitForText(".M src/app.ts"); // entry loaded, not just chrome

    await harness.press("RETURN");
    await harness.waitForText("Staging: src/app.ts");
    await harness.press("TAB");
    await harness.waitForText("nothing on the staged side");
  });
});

describe("discard / reset menu (D)", () => {
  test("delete untracked files: preview, requireYes gate, then clean keeps ignored", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    // Commit an ignore rule, then leave one untracked and one ignored file.
    repo.write(".gitignore", "*.log\n");
    repo.git("add .gitignore");
    repo.git('commit -qm "ignore rules"');
    repo.write("scratch.txt", "temp\n");
    repo.write("debug.log", "noise\n");
    harness = await launchApp(repo);
    await harness.waitForText("scratch.txt");

    await harness.press("2"); // focus the files panel
    await harness.press("D", { shift: true });
    // The menu shows all four options.
    await harness.waitForText("Discard / reset working tree");
    const menu = harness.screen();
    expect(menu).toContain("discard all changes (nuke)");
    expect(menu).toContain("discard unstaged changes");
    expect(menu).toContain("delete untracked files");
    expect(menu).toContain("delete untracked + ignored files");

    // esc closes it.
    await harness.press("ESCAPE");
    await harness.waitForGone("Discard / reset working tree");

    // Reopen and pick the third item, "delete untracked files".
    await harness.press("D", { shift: true });
    await harness.waitForText("Discard / reset working tree");
    await harness.press("j");
    await harness.press("j");
    await harness.press("RETURN");

    // The confirm names the count and shows the real untracked path as detail
    // (the ignored file is NOT previewed — clean -fd leaves it).
    await harness.waitForText("Delete untracked files?");
    const confirm = harness.screen();
    expect(confirm).toContain("Permanently delete 1 untracked file.");
    expect(confirm).toContain("scratch.txt");
    expect(confirm).not.toContain("debug.log");

    // requireYes: Enter must NOT run it — the file survives and the modal stays.
    await harness.press("RETURN");
    expect(fs.existsSync(path.join(repo.root, "scratch.txt"))).toBe(true);
    expect(harness.screen()).toContain("Delete untracked files?");

    // y runs it: the untracked file is gone, the ignored file untouched.
    await harness.press("y");
    await harness.waitForText("deleted 1 untracked file");
    expect(fs.existsSync(path.join(repo.root, "scratch.txt"))).toBe(false);
    expect(fs.existsSync(path.join(repo.root, "debug.log"))).toBe(true);
  });

  test("discard all changes (nuke): y wipes tracked + untracked", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("src/app.ts", "totally rewritten\n"); // unstaged tracked change
    repo.write("scratch.txt", "temp\n"); // untracked
    // A nested git repo: clean without -ff SKIPS it, so the nuke confirm must
    // not list it — its preview would otherwise promise a delete that never
    // happens (the untracked half comes from previewClean for this reason).
    repo.write("nested/n.txt", "n\n");
    repo.git("init -q nested");
    harness = await launchApp(repo);
    await harness.waitForText("scratch.txt");

    await harness.press("2");
    await harness.press("D", { shift: true });
    await harness.waitForText("Discard / reset working tree");
    await harness.press("RETURN"); // item 0 = nuke
    await harness.waitForText("Discard all changes?");
    const confirm = harness.screen();
    expect(confirm).toContain("scratch.txt"); // path shown as detail
    // Count 2 (src/app.ts + scratch.txt), NOT 3: the skipped nested repo is
    // not promised. (The sidebar behind the modal still shows nested/, so a
    // screen-wide not-toContain can't pin this — the count does.)
    expect(confirm).toContain("Permanently discard changes in 2 files.");

    // requireYes gate: Enter does nothing.
    await harness.press("RETURN");
    expect(harness.screen()).toContain("Discard all changes?");

    await harness.press("y");
    await harness.waitForText("discarded all changes");
    // Everything is gone EXCEPT the nested repo clean skips.
    expect(repo.git("status --porcelain").trim()).toBe("?? nested/");
    expect(fs.existsSync(path.join(repo.root, "scratch.txt"))).toBe(false);
    expect(fs.existsSync(path.join(repo.root, "nested/n.txt"))).toBe(true);
  });

  test("discard unstaged changes: filter excludes staged-only + untracked, then reverts", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const committed = fs.readFileSync(path.join(repo.root, "src/app.ts"), "utf8");
    // An unstaged tracked change (the only thing this option targets).
    repo.write("src/app.ts", "totally rewritten unstaged\n");
    // A staged-only change: worktree matches the index, so worktree === "."
    // and the filter must NOT count it (staged changes survive this option).
    repo.write("README.md", "# staged only\n");
    repo.git("add README.md");
    // An untracked file: isUntracked, so the filter must NOT count it either.
    repo.write("scratch.txt", "temp\n");
    harness = await launchApp(repo);
    await harness.waitForText("scratch.txt");

    await harness.press("2");
    await harness.press("D", { shift: true });
    await harness.waitForText("Discard / reset working tree");
    await harness.press("j"); // item 0 (nuke) → item 1 (discard unstaged)
    await harness.press("RETURN");

    await harness.waitForText("Discard unstaged changes?");
    const confirm = harness.screen();
    // Count 1 pins the filter: only src/app.ts qualifies. The staged-only
    // README and the untracked scratch.txt are both excluded (the sidebar
    // behind the modal still lists them, so the count is the load-bearing
    // assertion, not a screen-wide not-toContain).
    expect(confirm).toContain("Permanently revert unstaged changes in 1 file.");
    expect(confirm).toContain("src/app.ts");

    // requireYes gate: Enter does not run it.
    await harness.press("RETURN");
    expect(harness.screen()).toContain("Discard unstaged changes?");

    await harness.press("y");
    await harness.waitForText("discarded unstaged changes");
    // src/app.ts reverted to the committed blob (it was unstaged).
    expect(fs.readFileSync(path.join(repo.root, "src/app.ts"), "utf8")).toBe(committed);
    // The staged README blob survives; the untracked file is untouched.
    expect(repo.git("show :README.md")).toBe("# staged only\n");
    expect(fs.existsSync(path.join(repo.root, "scratch.txt"))).toBe(true);
  });

  test("discard unstaged changes: empty target set reports, runs nothing", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    // Only a staged-only change and an untracked file — no unstaged tracked
    // modification, so the option's target set is empty.
    repo.write("README.md", "# staged only\n");
    repo.git("add README.md");
    repo.write("scratch.txt", "temp\n");
    harness = await launchApp(repo);
    await harness.waitForText("scratch.txt");

    await harness.press("2");
    await harness.press("D", { shift: true });
    await harness.waitForText("Discard / reset working tree");
    await harness.press("j"); // item 1 (discard unstaged)
    await harness.press("RETURN");

    // The empty branch: a notice, no confirm, nothing touched.
    await harness.waitForText("no unstaged changes");
    expect(harness.screen()).not.toContain("Discard unstaged changes?");
    expect(repo.git("show :README.md")).toBe("# staged only\n");
    expect(fs.existsSync(path.join(repo.root, "scratch.txt"))).toBe(true);
  });

  test("clean tree: nuke and clean picks notice instead of an empty confirm", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("working tree clean"); // the panel's emptyText

    // Nuke on a clean tree: the 0-length guard notices and never confirms
    // ("Permanently discard changes in 0 files." must be unrepresentable).
    await harness.press("2");
    await harness.press("D", { shift: true });
    await harness.waitForText("Discard / reset working tree");
    await harness.press("RETURN"); // item 0 = nuke
    await harness.waitForGone("Discard / reset working tree");
    expect(harness.screen()).not.toContain("Discard all changes?");

    // Same for the clean -fd pick.
    await harness.press("D", { shift: true });
    await harness.waitForText("Discard / reset working tree");
    await harness.press("j");
    await harness.press("j");
    await harness.press("RETURN"); // item 2 = delete untracked
    await harness.waitForText("no untracked files");
    expect(harness.screen()).not.toContain("Delete untracked files?");
  });

  test("D mid-merge refuses: the activity gate keeps paused state intact", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedMergeConflict(repo);
    harness = await launchApp(repo);
    await harness.waitForText("MERGING");

    await harness.press("2");
    await harness.waitForText("UU README.md");
    await harness.press("D", { shift: true });

    // The gate fires the notice instead of opening the nuke menu — a regression
    // dropping deps.activity() would run reset --hard + clean and shred the
    // paused merge, so this asserts the notice AND that MERGE_HEAD survives.
    await harness.waitForText("finish the current operation first");
    expect(harness.screen()).not.toContain("Discard / reset working tree");
    expect(fs.existsSync(path.join(repo.root, ".git", "MERGE_HEAD"))).toBe(true);
    expect(repo.git("status --porcelain")).toContain("UU README.md");
  });
});

describe("conflict continue", () => {
  test("resolve → stage → C completes the merge in-app", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedMergeConflict(repo);
    harness = await launchApp(repo);
    await harness.waitForText("MERGING");

    // Resolve outside (an editor would), then stage + continue inside.
    repo.write("README.md", "# fixture resolved\n");
    await harness.type("R"); // refresh (uppercase, lazygit parity)
    await harness.press("2");
    await harness.waitForText("UU README.md");
    await harness.press(" ");
    await harness.waitForText("staged README.md");
    await harness.press("m");
    await harness.waitForText("merging options");
    await harness.press("c");
    await harness.waitForText("merging continued");
    await harness.waitForGone("MERGING");
    expect(fs.existsSync(path.join(repo.root, ".git", "MERGE_HEAD"))).toBe(false);
    expect(repo.git("log -1 --format=%s")).toContain("Merge");
  });
});

describe("conflict skip", () => {
  test("s skips the conflicting commit and completes the rebase", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "f.txt", "a\n", "base f");
    seedCommit(repo, "f.txt", "b\n", "mid f");
    seedCommit(repo, "f.txt", "c\n", "top f");
    harness = await launchApp(repo);
    await harness.waitForText("top f");

    await harness.press("4");
    await harness.press("<");
    await harness.press("j"); // top f → mid f
    await harness.press("d"); // dropping "mid f" makes "top f" conflict on replay
    await harness.waitForText("Drop commit?");
    await harness.press("y");
    await harness.waitForText("conflict — resolve files");
    await harness.waitForText("REBASING");

    await harness.press("m");
    await harness.waitForText("rebasing options");
    await harness.press("s");
    await harness.waitForText("Skip this commit?");
    await harness.press("y");
    await harness.waitForText("commit skipped");
    await harness.waitForGone("REBASING");
    // Both the dropped and the skipped commit are gone; the tree is back at base.
    const log = repo.git("log --format=%s");
    expect(log).not.toContain("mid f");
    expect(log).not.toContain("top f");
    expect(fs.readFileSync(path.join(repo.root, "f.txt"), "utf8")).toBe("a\n");
  });

  test("skip that lands on the next conflict re-arms conflict mode", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "f.txt", "a\n", "base f");
    seedCommit(repo, "f.txt", "b\n", "mid f");
    seedCommit(repo, "f.txt", "c\n", "top f");
    seedCommit(repo, "f.txt", "d\n", "top2 f");
    harness = await launchApp(repo);
    await harness.waitForText("top2 f");

    await harness.press("4");
    await harness.press("<");
    await harness.press("j");
    await harness.press("j"); // top2 f → top f → mid f
    await harness.press("d"); // dropping "mid f": every later replay conflicts
    await harness.waitForText("Drop commit?");
    await harness.press("y");
    await harness.waitForText("conflict — resolve files");
    // The banner rides the same state that arms the conflict key context —
    // pressing s on the notice alone can race the refresh.
    await harness.waitForText("REBASING");

    // Skipping "top f" throws again on "top2 f": the interceptor must re-arm
    // conflict mode instead of reporting success.
    await harness.press("m");
    await harness.waitForText("rebasing options");
    await harness.press("s");
    await harness.waitForText("Skip this commit?");
    await harness.press("y");
    await harness.waitForGone("Skip this commit?");
    await harness.waitForText("conflict — resolve files");
    await harness.waitForText("REBASING");
    expect(fs.existsSync(path.join(repo.root, ".git", "rebase-merge"))).toBe(true);

    await harness.press("m");
    await harness.waitForText("rebasing options");
    await harness.press("s");
    await harness.waitForText("Skip this commit?");
    await harness.press("y");
    await harness.waitForText("commit skipped");
    await harness.waitForGone("REBASING");
    const log = repo.git("log --format=%s");
    expect(log).toContain("base f");
    expect(log).not.toContain("mid f");
    expect(log).not.toContain("top f");
    expect(log).not.toContain("top2 f");
    expect(fs.readFileSync(path.join(repo.root, "f.txt"), "utf8")).toBe("a\n");
  });

  test("a merge conflict has no skip step", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedMergeConflict(repo);
    harness = await launchApp(repo);
    await harness.waitForText("MERGING");

    // lazygit omits the row rather than offering one that refuses (CanSkip):
    // a merge has nothing to skip, so the menu is continue + abort only.
    await harness.press("m");
    await harness.waitForText("merging options");
    const menu = harness.screen();
    expect(menu).toContain("continue");
    expect(menu).toContain("abort");
    expect(menu).not.toContain("skip");
    expect(fs.existsSync(path.join(repo.root, ".git", "MERGE_HEAD"))).toBe(true);
  });
});

describe("history edits that conflict", () => {
  test("a conflicting amend shows the fixup-aware notice; abort keeps the fixup commit", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "c.txt", "one\n", "c one");
    seedCommit(repo, "c.txt", "two\n", "c two");
    repo.write("c.txt", "three\n");
    repo.git("add c.txt");
    harness = await launchApp(repo);
    await harness.waitForText("c two");

    await harness.press("4");
    await harness.press("<");
    await harness.press("j"); // newest-first: c two → c one
    await harness.type("A");
    await harness.waitForText("Amend into commit?");
    await harness.press("y");
    // The three→two change cannot replay onto "one": the amend-specific
    // conflict notice must appear (not the generic one).
    await harness.waitForText("abort keeps your change");
    await harness.waitForText("REBASING");

    await harness.press("m");
    await harness.waitForText("rebasing options");
    await harness.press("a");
    await harness.waitForText("Abort rebasing?");
    await harness.press("y");
    await harness.waitForText("aborted rebasing");
    // Documented behavior: the staged changes survive as a fixup! commit.
    expect(repo.git("log -1 --format=%s")).toContain("fixup!");
  });

  test("a conflicting drop resolves through the ops menu", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "f.txt", "a\n", "base f");
    seedCommit(repo, "f.txt", "b\n", "mid f");
    seedCommit(repo, "f.txt", "c\n", "top f");
    harness = await launchApp(repo);
    await harness.waitForText("top f");

    await harness.press("4");
    await harness.press("<");
    await harness.press("j"); // top f → mid f
    await harness.press("d");
    await harness.waitForText("Drop commit?");
    await harness.press("y");
    // Replaying "top f" (b→c) onto "base f" (a) conflicts.
    await harness.waitForText("conflict — resolve files");
    await harness.waitForText("REBASING");

    repo.write("f.txt", "c\n");
    repo.git("add f.txt");
    await harness.press("m");
    await harness.waitForText("rebasing options");
    await harness.press("c");
    await harness.waitForText("rebasing continued");
    await harness.waitForGone("REBASING");
    expect(repo.git("log --format=%s")).not.toContain("mid f");
    expect(fs.readFileSync(path.join(repo.root, "f.txt"), "utf8")).toBe("c\n");
  });
});

describe("staging select whole hunk (a)", () => {
  // A 30-line file, committed, then two well-separated edits: line 3 (hunk 1,
  // one changed line) and the final two lines (hunk 2, two changed lines with
  // NO trailing context, so the hunk's last row IS a changed line).
  const seedTwoHunkFile = (repo: ReturnType<typeof createFixtureRepo>) => {
    const base = Array.from({ length: 30 }, (_, i) => `const v${i} = ${i};`);
    repo.write("src/app.ts", base.join("\n") + "\n");
    repo.git("add -A");
    repo.git('commit -qm "thirty lines"');
    const edited = [...base];
    edited[2] = "const v2 = 200;"; // hunk 1
    edited[28] = "const v28 = 2800;"; // hunk 2, first change
    edited[29] = "const v29 = 2900;"; // hunk 2, last change (final line)
    repo.write("src/app.ts", edited.join("\n") + "\n");
  };

  test("a mid-hunk selects the whole hunk; space stages only that hunk", async () => {
    const repo = createFixtureRepo();
    seedTwoHunkFile(repo);
    harness = await launchApp(repo);
    await harness.waitForText("src/app.ts");

    await harness.press("RETURN");
    await harness.waitForText("Staging: src/app.ts");
    await harness.press("]"); // jump to hunk 2's header
    await harness.press("j"); // move mid-hunk (off the header)
    await harness.press("a"); // select the whole hunk under the cursor
    await harness.press(" "); // stage it

    let staged = "";
    for (let attempt = 0; attempt < 80; attempt += 1) {
      try {
        staged = repo.git("show :src/app.ts");
        if (staged.includes("2900")) {
          break;
        }
      } catch {
        // not in index yet
      }
      await Bun.sleep(25);
    }
    // Both of hunk 2's changes staged; hunk 1's change left unstaged.
    expect(staged).toContain("const v28 = 2800;");
    expect(staged).toContain("const v29 = 2900;");
    expect(staged).not.toContain("const v2 = 200;");
  });

  test("a twice clears the selection (toggle); space then stages one line", async () => {
    const repo = createFixtureRepo();
    seedTwoHunkFile(repo);
    harness = await launchApp(repo);
    await harness.waitForText("src/app.ts");

    await harness.press("RETURN");
    await harness.waitForText("Staging: src/app.ts");
    await harness.press("]"); // hunk 2 header
    await harness.press("a"); // select whole hunk (cursor → last changed line)
    await harness.press("a"); // toggle OFF — selection cleared, cursor unchanged
    await harness.press(" "); // stage only the cursor's single line

    let staged = "";
    for (let attempt = 0; attempt < 80; attempt += 1) {
      try {
        staged = repo.git("show :src/app.ts");
        if (staged.includes("2900")) {
          break;
        }
      } catch {
        // not in index yet
      }
      await Bun.sleep(25);
    }
    // Only the final line staged — proof the second `a` dropped the hunk span.
    expect(staged).toContain("const v29 = 2900;");
    expect(staged).not.toContain("const v28 = 2800;");
    expect(staged).not.toContain("const v2 = 200;");
  });
});

describe("staging yank", () => {
  test("y copies the v-range and reports the line count", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const original = fs.readFileSync(path.join(repo.root, "src/app.ts"), "utf8");
    repo.write("src/app.ts", original + "const yankOne = 1;\nconst yankTwo = 2;\n");
    harness = await launchApp(repo);
    await harness.waitForText("src/app.ts");

    await harness.press("RETURN"); // staging editor
    await harness.waitForText("Staging: src/app.ts");
    await harness.press(">"); // last row
    await harness.press("v"); // anchor
    await harness.press("k"); // extend up one row
    await harness.press("o", { ctrl: true });
    await harness.waitForText("yanked 2 lines");

    // A lone cursor on the hunk header yanks the whole hunk: 3 context lines
    // (-U3 over the 8-line fixture) + the 2 added lines = exactly 5.
    await harness.press("<");
    await harness.press("o", { ctrl: true });
    await harness.waitForText("yanked 5 lines");
  });
});
