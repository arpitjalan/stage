/**
 * TUI flow tests for the panels beyond files: branches, history editing,
 * stash, line-level staging, conflict continue, and push against a real
 * bare remote. Same harness contract: real keys in, real frames + git out.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  createFixtureRepo,
  launchApp,
  seedBasicRepo,
  seedMergeConflict,
  type AppHarness,
} from "./harness";

let harness: AppHarness | null = null;

afterEach(() => {
  harness?.dispose();
  harness = null;
});

describe("branches panel", () => {
  test("n creates and checks out a branch through the input modal", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit"); // data, not just chrome

    await harness.press("3");
    await harness.press("n");
    await harness.waitForText("New branch off main");
    await harness.type("feature/test");
    await harness.press("RETURN");
    await harness.waitForText("switched to new branch feature/test");
    expect(repo.git("branch --show-current").trim()).toBe("feature/test");
  });

  test("space checks out the selected branch", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("branch other");
    harness = await launchApp(repo);
    await harness.waitForText("other");

    await harness.press("3");
    // Two branches; navigate until the preview shows other's log, then check out.
    await harness.press("g");
    if (!harness.screen().includes("other — recent commits")) {
      await harness.press("j");
      await harness.waitForText("other — recent commits");
    }
    await harness.press(" ");
    await harness.waitForText("checked out other");
    expect(repo.git("branch --show-current").trim()).toBe("other");
  });

  test("P pushes to a real bare remote", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const remote = path.join(repo.root, "..", `remote-${path.basename(repo.root)}.git`);
    execSync(`git init -q --bare ${JSON.stringify(remote)}`);
    repo.git(`remote add origin ${JSON.stringify(remote)}`);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.type("P");
    await harness.waitForText("pushed main");
    expect(execSync(`git log --format=%s -1`, { cwd: remote, encoding: "utf8" })).toContain(
      "initial commit",
    );
    fs.rmSync(remote, { recursive: true, force: true });
  });
});

describe("history editing", () => {
  test("R rewords HEAD through the prefilled modal", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.type("R");
    await harness.waitForText("Reword");
    await harness.waitForText("initial commit"); // prefill visible in textarea
    await harness.type("v2: ");
    await harness.press("s", { ctrl: true });
    await harness.waitForText("reworded: v2:");
    expect(repo.git("log -1 --format=%s")).toContain("v2: ");
  });

  test("d drops the selected commit after confirmation", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("second.txt", "x\n");
    repo.git("add -A");
    repo.git('commit -qm "droppable"');
    harness = await launchApp(repo);
    await harness.waitForText("droppable");

    await harness.press("4");
    await harness.press("g"); // newest (droppable)
    await harness.press("d");
    await harness.waitForText("Drop commit?");
    await harness.press("y");
    await harness.waitForText("dropped");
    expect(repo.git("log --format=%s")).not.toContain("droppable");
    expect(fs.existsSync(path.join(repo.root, "second.txt"))).toBe(false);
  });

  test("x opens the reset menu with a marked-destructive hard option", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.press("x");
    const frame = await harness.waitForText("Reset main to");
    expect(frame).toContain("keep changes staged");
    expect(frame).toContain("DISCARD all changes");
    await harness.press("ESCAPE");
    await harness.waitForGone("Reset main to");
  });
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
    await harness.press("G", { shift: true }); // last row = the second added line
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
    await harness.press("r");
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

describe("cherry-pick from the branch log", () => {
  test("space in the log view applies the commit onto the current branch", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("checkout -qb picksource");
    repo.write("picked.txt", "cherry\n");
    repo.git("add -A");
    repo.git('commit -qm "pickable commit"');
    repo.git("checkout -q main");
    harness = await launchApp(repo);
    await harness.waitForText("picksource");

    await harness.press("3");
    await harness.press("g");
    if (!harness.screen().includes("picksource — recent commits")) {
      await harness.press("j");
    }
    await harness.waitForText("picksource — recent commits");
    await harness.press("RETURN"); // enter the log view
    await harness.waitForText("cherry-pick"); // log footer hint
    await harness.press(" ");
    await harness.waitForText("Cherry-pick commit?");
    await harness.press("y");
    await harness.waitForText("cherry-picked");
    expect(repo.git("log -1 --format=%s")).toContain("pickable commit");
    expect(fs.existsSync(path.join(repo.root, "picked.txt"))).toBe(true);
  });
});
