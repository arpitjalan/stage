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
    await harness.press("a");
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
    await harness.type("C");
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
    await harness.press("s");
    await harness.waitForText("Skip this commit?");
    await harness.press("y");
    await harness.waitForGone("Skip this commit?");
    await harness.waitForText("conflict — resolve files");
    await harness.waitForText("REBASING");
    expect(fs.existsSync(path.join(repo.root, ".git", "rebase-merge"))).toBe(true);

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

    await harness.press("s");
    await harness.waitForText("merging has no skip step");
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
    await harness.waitForText("x abort keeps your change");
    await harness.waitForText("REBASING");

    await harness.press("x");
    await harness.waitForText("Abort rebasing?");
    await harness.press("y");
    await harness.waitForText("aborted rebasing");
    // Documented behavior: the staged changes survive as a fixup! commit.
    expect(repo.git("log -1 --format=%s")).toContain("fixup!");
  });

  test("a conflicting drop resolves through C continue", async () => {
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
    await harness.type("C");
    await harness.waitForText("rebasing continued");
    await harness.waitForGone("REBASING");
    expect(repo.git("log --format=%s")).not.toContain("mid f");
    expect(fs.readFileSync(path.join(repo.root, "f.txt"), "utf8")).toBe("c\n");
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
    await harness.press("y");
    await harness.waitForText("yanked 2 lines");

    // A lone cursor on the hunk header yanks the whole hunk: 3 context lines
    // (-U3 over the 8-line fixture) + the 2 added lines = exactly 5.
    await harness.press("<");
    await harness.press("y");
    await harness.waitForText("yanked 5 lines");
  });
});
