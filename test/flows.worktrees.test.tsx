/**
 * TUI flow tests: worktree awareness, the worktrees panel, session switching, and w new-worktree-from-ref.
 * Split from flows.test.tsx (same harness contract: real keys in, real
 * frames + git out); the shared afterEach boilerplate repeats per file.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createFixtureRepo,
  launchApp,
  seedBareRemote,
  seedBasicRepo,
  seedCommit,
  seedTag,
  type AppHarness,
} from "./harness";

let harness: AppHarness | null = null;

afterEach(async () => {
  await harness?.dispose();
  harness = null;
  // Tests that pin the no-engine path set this; never leak it forward.
  delete process.env["STAGE_NO_FFF"];
});

/** main + branch "held" checked out in a linked worktree named wt. */
const seedWorktreeRepo = (repo: ReturnType<typeof createFixtureRepo>) => {
  seedBasicRepo(repo);
  repo.git("branch held");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stage-wtflow-"));
  const disposeRepo = repo.dispose;
  repo.dispose = () => {
    fs.rmSync(dir, { recursive: true, force: true });
    disposeRepo();
  };
  repo.git(`worktree add -q ${JSON.stringify(path.join(dir, "wt"))} held`);
};

describe("worktree awareness", () => {
  test("the branches row marks a worktree-held branch; checkout offers a switch, delete refuses", async () => {
    const repo = createFixtureRepo();
    seedWorktreeRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("(worktree wt)"); // the marker itself

    await harness.press("3");
    await harness.press("/");
    await harness.type("held");
    await harness.press("RETURN");
    // Checkout of a held branch offers the switch (lazygit's
    // promptToCheckoutWorktree); declining changes nothing.
    await harness.press(" ");
    await harness.waitForText("switch there?");
    await harness.press("n");
    await harness.waitForGone("switch there?");
    expect(repo.git("branch --show-current").trim()).toBe("main"); // stayed put

    await harness.press("d");
    await harness.waitForText("cannot delete — checked out in worktree wt");
    expect(repo.git("branch --list held").trim()).not.toBe(""); // still exists

    // Accepting DOES switch the session there.
    await harness.press(" ");
    await harness.waitForText("switch there?");
    await harness.press("y");
    await harness.waitForText("switched to worktree wt");
    await harness.waitForText("held");
  });

  test("an externally added worktree is noticed by the watcher (no keypress)", async () => {
    // Pins the worktrees/ signal prefix (watcher.ts): guards and markers must
    // not go stale when `git worktree add` runs outside stage.
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("branch held");
    harness = await launchApp(repo);
    await harness.waitForText("held");
    expect(harness.screen()).not.toContain("(worktree");

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stage-wtwatch-"));
    const disposeRepo = repo.dispose;
    repo.dispose = () => {
      fs.rmSync(dir, { recursive: true, force: true });
      disposeRepo();
    };
    repo.git(`worktree add -q ${JSON.stringify(path.join(dir, "wt"))} held`);
    await harness.waitForText("(worktree wt)", 200); // watcher-driven, debounced
  });

  test("non-held branches keep working normally while worktrees exist", async () => {
    // The positive direction: an over-eager guard (broken isCurrent compare,
    // wrong branch match) must not refuse legitimate checkouts or paint
    // markers on free rows.
    const repo = createFixtureRepo();
    seedWorktreeRepo(repo);
    repo.git("branch free");
    harness = await launchApp(repo);
    const frame = await harness.waitForText("(worktree wt)");
    // Exactly one marker: held's row, never main's or free's.
    expect(frame.split("(worktree").length - 1).toBe(1);

    await harness.press("3");
    await harness.press("/");
    await harness.type("free");
    await harness.press("RETURN");
    await harness.press(" ");
    await harness.waitForText("checked out free");
    expect(repo.git("branch --show-current").trim()).toBe("free");
  });

  test("a range delete spanning a worktree-held branch refuses the whole span", async () => {
    const repo = createFixtureRepo();
    seedWorktreeRepo(repo);
    repo.git("branch z-plain");
    repo.git("branch -m held z-held"); // shared prefix for the filter
    harness = await launchApp(repo);
    await harness.waitForText("(worktree wt)");

    await harness.press("3");
    await harness.press("/");
    await harness.type("z-");
    await harness.press("RETURN");
    await harness.press("<");
    await harness.press("v");
    await harness.press(">");
    await harness.waitForText("2 selected");
    await harness.press("d");
    await harness.waitForText("checked out in a worktree) — shrink the selection");
    expect(repo.git("branch --list z-held").trim()).not.toBe("");
    expect(repo.git("branch --list z-plain").trim()).not.toBe("");
  });

  test("f refuses to fast-forward a branch checked out in another worktree", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const origin = seedBareRemote(repo, "origin");
    repo.git("push -q -u origin main");
    repo.git("checkout -qb feature");
    seedCommit(repo, "feat.txt", "f\n", "feature work");
    repo.git("push -q -u origin feature");
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "stage-wtff-other-"));
    const wtDir = fs.mkdtempSync(path.join(os.tmpdir(), "stage-wtff-wt-"));
    const disposeRepo = repo.dispose;
    repo.dispose = () => {
      fs.rmSync(other, { recursive: true, force: true });
      fs.rmSync(wtDir, { recursive: true, force: true });
      disposeRepo();
    };
    execSync(`git clone -q ${JSON.stringify(origin)} ${JSON.stringify(other)}`);
    execSync(
      "git config user.email t@t && git config user.name t && git checkout -q feature && echo more >> feat.txt && git commit -qam remote-advance && git push -q",
      { cwd: other, shell: "/bin/sh" },
    );
    repo.git("checkout -q main");
    repo.git("fetch -q origin");
    // feature is behind 1 AND checked out in a linked worktree.
    repo.git(`worktree add -q ${JSON.stringify(path.join(wtDir, "wt"))} feature`);
    const before = repo.git("rev-parse feature").trim();
    harness = await launchApp(repo);
    await harness.waitForText("↓1"); // track glyph, not subject (recorded lesson)

    await harness.press("3");
    await harness.press("/");
    await harness.type("feature");
    await harness.press("RETURN");
    await harness.press("f");
    await harness.waitForText("checked out in worktree wt — fast-forward it there");
    expect(repo.git("rev-parse feature").trim()).toBe(before); // NOT moved
  });
});

describe("worktrees panel (files slot tab)", () => {
  test("] switches to worktrees: rows, flags, and the worktree's log", async () => {
    const repo = createFixtureRepo();
    seedWorktreeRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("(worktree wt)");

    await harness.press("2");
    await harness.press("]");
    const frame = await harness.waitForText("Worktrees");
    expect(frame).toContain("current");
    expect(frame).toContain("main");
    expect(frame).toContain("wt");

    await harness.press("j"); // current-first order: row 1 is the linked wt
    await harness.waitForText("wt — held"); // main-pane title: name — branch · path
    await harness.waitForText("initial commit"); // …and its log
  });

  test("n adds a worktree for an existing branch via the location menu", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const branch = `topic-${Date.now()}`;
    repo.git(`branch ${branch}`);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("2");
    await harness.press("]");
    await harness.waitForText("Worktrees");
    await harness.press("n");
    await harness.waitForText("New worktree");
    await harness.type(branch);
    await harness.press("RETURN");
    // Location menu: first candidate = <tmp>/<branch> (the repo's parent dir).
    const menu = await harness.waitForText("Worktree location");
    expect(menu).toContain(branch);
    const target = path.join(path.dirname(repo.root), branch);
    const disposeRepo = repo.dispose;
    repo.dispose = () => {
      fs.rmSync(target, { recursive: true, force: true });
      disposeRepo();
    };
    await harness.press("RETURN");
    await harness.waitForText(`added worktree for ${branch}`);
    expect(repo.git("worktree list")).toContain(branch);
    expect(execSync("git branch --show-current", { cwd: target, encoding: "utf8" }).trim()).toBe(
      branch,
    );
  });

  test("d removes a dirty worktree through menu, warning, and typed confirm", async () => {
    const repo = createFixtureRepo();
    seedWorktreeRepo(repo);
    // Make the linked worktree dirty so the force warning must appear.
    const wtPath = repo
      .git("worktree list --porcelain")
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.slice("worktree ".length))
      .find((p) => p.endsWith("/wt"))!;
    fs.writeFileSync(path.join(wtPath, "scratch.txt"), "dirt\n");
    harness = await launchApp(repo);
    await harness.waitForText("(worktree wt)");

    await harness.press("2");
    await harness.press("]");
    await harness.waitForText("Worktrees");
    await harness.press("j");
    await harness.press("d");
    await harness.waitForText("Remove worktree wt");
    await harness.press("RETURN"); // first item: remove worktree only
    // Warning leads the message (a long tail may truncate at modal width).
    const confirm = await harness.waitForText("modified or untracked");
    expect(confirm).toContain("wt has modified or untracked");
    await harness.press("y");
    await harness.waitForText("removed worktree wt");
    expect(repo.git("worktree list")).not.toContain("/wt");
    expect(repo.git("branch --list held").trim()).not.toBe(""); // branch kept
  });

  test("d's second item also deletes the branch", async () => {
    const repo = createFixtureRepo();
    seedWorktreeRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("(worktree wt)");

    await harness.press("2");
    await harness.press("]");
    await harness.waitForText("Worktrees");
    await harness.press("j");
    await harness.press("d");
    await harness.waitForText("Remove worktree wt");
    await harness.press("j"); // second item: remove + delete branch held
    await harness.press("RETURN");
    await harness.waitForText("delete held");
    await harness.press("y");
    await harness.waitForText("removed worktree wt");
    expect(repo.git("worktree list")).not.toContain("/wt");
    expect(repo.git("branch --list held").trim()).toBe(""); // branch gone
  });
});

describe("worktree switch (stage 3)", () => {
  test("space re-points the whole session at the worktree, and back", async () => {
    const repo = createFixtureRepo();
    seedWorktreeRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("(worktree wt)");

    await harness.press("2");
    await harness.press("]");
    await harness.waitForText("Worktrees");
    await harness.press("j"); // the linked worktree row
    await harness.press(" ");
    await harness.waitForText("switched to worktree wt");
    // The remounted session points at the worktree: its branch is now HEAD,
    // and the PROCESS cwd moved too ($EDITOR/custom-command inheritance —
    // the UI can look right while chdir silently regressed).
    await harness.waitForText("held");
    expect(fs.realpathSync(process.cwd()).endsWith("/wt")).toBe(true);
    await harness.press("2");
    await harness.press("]");
    // Sync on row DATA (chrome paints first — recorded hazard); the current
    // flag moving onto wt is also the assertion.
    await harness.waitForText("wt held current");

    // And back: the main worktree is now row 2 (current-first order).
    await harness.press("j");
    await harness.press(" ");
    await harness.waitForText("switched to worktree");
    await harness.waitForText("* main"); // branches panel back on main's HEAD
  });

  test("a rebase paused in the OLD worktree survives switching away and back", async () => {
    // The handler comment asserts a paused operation is the old worktree's
    // on-disk state and safe to leave — this pins it.
    const repo = createFixtureRepo();
    seedWorktreeRepo(repo);
    // Conflicting rebase in the MAIN worktree (the one we switch away from).
    repo.write("clash.txt", "side\n");
    repo.git("add -A");
    repo.git("commit -qm side-version");
    repo.git("checkout -q -b other HEAD~1");
    repo.write("clash.txt", "other\n");
    repo.git("add -A");
    repo.git("commit -qm other-version");
    try {
      repo.git("rebase main");
    } catch {
      // stops on the conflict — the paused state we want
    }
    harness = await launchApp(repo);
    await harness.waitForText("REBASING");

    await harness.press("2");
    await harness.press("]");
    // Sync on ROW DATA, not the tab title — panel chrome paints before data
    // (recorded hazard), and j+space on an empty list lands on the wrong row.
    await harness.waitForText("wt held");
    await harness.press("j");
    await harness.press(" ");
    await harness.waitForText("switched to worktree wt");
    await harness.waitForGone("REBASING"); // the wt session is clean

    // Back: the paused rebase is still there, banner and all.
    await harness.press("2");
    await harness.press("]");
    await harness.waitForText("current"); // fresh session's rows are in
    await harness.press("j");
    await harness.press(" ");
    await harness.waitForText("switched to worktree");
    await harness.waitForText("REBASING");
  });

  test("switch refuses the current worktree and a missing directory", async () => {
    const repo = createFixtureRepo();
    seedWorktreeRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("(worktree wt)");

    await harness.press("2");
    await harness.press("]");
    await harness.waitForText("Worktrees");
    await harness.press(" "); // row 0 = the current worktree
    await harness.waitForText("already in this worktree");

    // Delete the linked worktree's dir behind the app's back; the row turns
    // missing and space must refuse instead of remounting into a dead path.
    const wtPath = repo
      .git("worktree list --porcelain")
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.slice("worktree ".length))
      .find((p) => p.endsWith("/wt"))!;
    fs.rmSync(wtPath, { recursive: true, force: true });
    // The deleted DIR is outside every watched path (only .git/worktrees
    // registration changes are seen) — refresh manually, like a user would.
    await harness.type("R");
    await harness.waitForText("missing");
    await harness.press("j");
    await harness.press(" ");
    await harness.waitForText("worktree directory is missing");
  });
});

describe("w — new worktree from a ref (stage 4)", () => {
  /** Track a to-be-created worktree dir for cleanup. */
  const expectTarget = (repo: ReturnType<typeof createFixtureRepo>, name: string) => {
    const target = path.join(path.dirname(repo.root), name);
    const disposeRepo = repo.dispose;
    repo.dispose = () => {
      fs.rmSync(target, { recursive: true, force: true });
      disposeRepo();
    };
    return target;
  };

  test("branches w: the checkout-worktree route; held branches carry the refusal", async () => {
    const repo = createFixtureRepo();
    seedWorktreeRepo(repo);
    repo.git("branch free");
    harness = await launchApp(repo);
    await harness.waitForText("(worktree wt)");

    // Held branch: the checkout item names the holder and picking it refuses.
    await harness.press("3");
    await harness.press("/");
    await harness.type("held");
    await harness.press("RETURN");
    await harness.press("w");
    const menu = await harness.waitForText("New worktree from held");
    expect(menu).toContain("held by worktree wt");
    await harness.press("j"); // the checkout item
    await harness.press("RETURN");
    await harness.waitForText("checked out in worktree wt");

    // Free branch: the same route creates and checks out. Clear the KEPT
    // filter first or the new query appends onto it.
    await harness.press("ESCAPE");
    await harness.waitForGone("/held");
    await harness.press("/");
    await harness.type("free");
    await harness.press("RETURN");
    await harness.press("w");
    await harness.waitForText("New worktree from free");
    await harness.press("j");
    await harness.press("RETURN");
    await harness.waitForText("Worktree location");
    await harness.press("RETURN");
    await harness.waitForText("added worktree for free");
    // The location menu's FIRST candidate is the linked worktree's parent
    // (lazygit's order), which lives inside seedWorktreeRepo's temp dir —
    // find the real path from git rather than assuming, and let that seed
    // helper's dispose clean it up.
    const target = repo
      .git("worktree list --porcelain")
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.slice("worktree ".length))
      .find((p) => p.endsWith("/free"))!;
    expect(execSync("git branch --show-current", { cwd: target, encoding: "utf8" }).trim()).toBe(
      "free",
    );
  });

  test("commits w: detached worktree with a prompted name", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const sha = repo.git("rev-parse HEAD").trim();
    const target = expectTarget(repo, "peek");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.press("w");
    await harness.waitForText("New worktree from");
    await harness.press("j"); // commits menu: [new branch, detached]
    await harness.press("RETURN");
    await harness.waitForText("Worktree name");
    await harness.type("peek");
    await harness.press("RETURN");
    await harness.waitForText("Worktree location");
    await harness.press("RETURN");
    await harness.waitForText("added worktree detached");
    expect(execSync("git rev-parse HEAD", { cwd: target, encoding: "utf8" }).trim()).toBe(sha);
    expect(execSync("git branch --show-current", { cwd: target, encoding: "utf8" }).trim()).toBe(
      "",
    ); // detached
  });

  test("tags w: new branch + worktree off the tag", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedTag(repo, "v1");
    const tagSha = repo.git("rev-parse v1^{commit}").trim();
    const target = expectTarget(repo, "fromtag");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.press("]");
    await harness.press("]"); // branches → remotes → tags
    await harness.waitForText("v1");
    await harness.press("w");
    await harness.waitForText("New worktree from v1");
    await harness.press("RETURN"); // first item: new branch + worktree
    await harness.waitForText("New branch off v1");
    await harness.type("fromtag");
    await harness.press("RETURN");
    await harness.waitForText("Worktree location");
    await harness.press("RETURN");
    await harness.waitForText("added worktree fromtag off v1");
    expect(execSync("git rev-parse HEAD", { cwd: target, encoding: "utf8" }).trim()).toBe(tagSha);
    expect(execSync("git branch --show-current", { cwd: target, encoding: "utf8" }).trim()).toBe(
      "fromtag",
    );
  });

  test("stash w: detached worktree at the stash commit (stash@{n} base form)", async () => {
    // The stash base is the one ref FORM lazygit spells differently
    // (refs/stash@{n} vs our stash@{n}) — probed equivalent; this pins it.
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("wip.txt", "wip\n");
    repo.git("add -A");
    repo.git('stash push -m "wip work"');
    const stashSha = repo.git("rev-parse stash@{0}").trim();
    const target = expectTarget(repo, "stashpeek");
    harness = await launchApp(repo);
    await harness.waitForText("wip work");

    await harness.press("5");
    await harness.press("w");
    await harness.waitForText("New worktree from stash@{0}");
    await harness.press("j"); // detached route
    await harness.press("RETURN");
    await harness.waitForText("Worktree name");
    await harness.type("stashpeek");
    await harness.press("RETURN");
    await harness.waitForText("Worktree location");
    await harness.press("RETURN");
    await harness.waitForText("added worktree detached");
    expect(execSync("git rev-parse HEAD", { cwd: target, encoding: "utf8" }).trim()).toBe(stashSha);
  });

  test("remotes w: new local tracking branch + worktree (prefilled name)", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedBareRemote(repo, "origin");
    repo.git("push -qu origin main");
    repo.git("checkout -qb feature");
    seedCommit(repo, "feat.txt", "f\n", "feature work");
    repo.git("push -qu origin feature");
    repo.git("checkout -q main");
    repo.git("branch -D feature"); // only origin/feature remains
    const target = expectTarget(repo, "feature");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.press("]"); // remotes tab (lone remote auto-expands)
    await harness.waitForText("origin");
    await harness.press("/");
    await harness.type("feature");
    await harness.press("RETURN");
    await harness.press("w");
    await harness.waitForText("New worktree from origin/feature");
    await harness.press("RETURN"); // new local tracking branch + worktree
    await harness.waitForText("New branch off origin/feature");
    await harness.press("RETURN"); // prefilled "feature"
    await harness.waitForText("Worktree location");
    await harness.press("RETURN");
    await harness.waitForText("added worktree feature off origin/feature");
    expect(execSync("git branch --show-current", { cwd: target, encoding: "utf8" }).trim()).toBe(
      "feature",
    );
    expect(
      execSync("git rev-parse --abbrev-ref feature@{upstream}", {
        cwd: repo.root,
        encoding: "utf8",
      }).trim(),
    ).toBe("origin/feature");
  });
});
