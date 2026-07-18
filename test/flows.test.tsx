/**
 * TUI flow tests for the panels beyond files: branches, history editing,
 * stash, line-level staging, conflict continue, and push against a real
 * bare remote. Same harness contract: real keys in, real frames + git out.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import { setIgnoreWhitespace } from "../src/core/diffs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createFixtureRepo,
  launchApp,
  seedBareRemote,
  seedBasicRepo,
  seedCommit,
  seedMergeConflict,
  seedTag,
  type AppHarness,
} from "./harness";

let harness: AppHarness | null = null;

afterEach(() => {
  harness?.dispose();
  harness = null;
  // Tests that pin the no-engine path set this; never leak it forward.
  delete process.env["STAGE_NO_FFF"];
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
    await harness.press("<");
    if (!harness.screen().includes("other — recent commits")) {
      await harness.press("j");
      await harness.waitForText("other — recent commits");
    }
    await harness.press(" ");
    await harness.waitForText("checked out other");
    expect(repo.git("branch --show-current").trim()).toBe("other");
  });

  test("an orphan checkout lists the unborn branch as head, not detached", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("checkout -q --orphan draft");
    harness = await launchApp(repo);

    // The end-to-end proof of the unborn stand-in: HEAD's branch has no ref
    // yet (for-each-ref omits it), but the panel still marks it current —
    // and does NOT dress it up as a detached HEAD.
    await harness.waitForText("* draft");
    expect(harness.screen()).not.toContain("* main");
    expect(harness.screen()).not.toContain("HEAD detached");

    // Its preview cannot `git log` a ref that does not exist.
    await harness.press("3");
    await harness.press("<"); // the stand-in sorts first
    await harness.waitForText("no commits yet");

    // Neither can `checkout -b` resolve it as a base rev.
    await harness.press("n");
    await harness.waitForText("no commits yet — nothing to branch from");
    expect(harness.screen()).not.toContain("New branch off");
  });

  // Select `branch`'s row: previews build async, so each candidate row gets a
  // short waitForText window before moving on (same budget story as openLog
  // below — a bare screen poll would overshoot the row under load).
  const selectBranch = async (branch: string) => {
    const app = harness!;
    const title = `${branch} — recent commits`;
    await app.press("3");
    await app.press("<");
    for (let presses = 0; presses < 3; presses += 1) {
      try {
        await app.waitForText(title, 20);
        break;
      } catch {
        await app.press("j");
      }
    }
    await app.waitForText(title, 200);
  };

  test("r rebases the current branch onto the selected one, autostashing dirty files", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("checkout -qb feature");
    seedCommit(repo, "feature.txt", "f\n", "feature work");
    repo.git("checkout -q main");
    seedCommit(repo, "main.txt", "m\n", "main advance");
    repo.git("checkout -q feature");
    // A dirty TRACKED file: plain `git rebase` refuses without --autostash.
    repo.write("src/app.ts", "const dirty = 1;\n");
    harness = await launchApp(repo);
    await harness.waitForText("feature work");

    await selectBranch("main");
    await harness.press("r");
    await harness.waitForText("Rebase branch?");
    await harness.waitForText("Replay feature's commits on top of main.");
    await harness.press("y");
    await harness.waitForText("rebased feature onto main");

    // Linear history: feature's commit now sits on top of main's.
    expect(repo.git("log --format=%s").trim().split("\n")).toEqual([
      "feature work",
      "main advance",
      "initial commit",
    ]);
    // The autostashed change came back unstaged and intact.
    expect(fs.readFileSync(path.join(repo.root, "src/app.ts"), "utf8")).toBe("const dirty = 1;\n");
    expect(repo.git("status --porcelain")).toContain("src/app.ts");
  });

  test("r on the checked-out branch refuses with a notice", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("branch other"); // second branch so the panel has a non-HEAD row too
    harness = await launchApp(repo);
    await harness.waitForText("other");

    await selectBranch("main"); // main is checked out
    await harness.press("r");
    await harness.waitForText("cannot rebase onto the checked-out branch");
  });

  test("r on an already-contained branch is a no-op notice, not a confirm", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("branch other"); // same tip as main → nothing to replay
    harness = await launchApp(repo);
    await harness.waitForText("other");

    await selectBranch("other");
    await harness.press("r");
    await harness.waitForText("already up to date with other");
    expect(harness.screen()).not.toContain("Rebase branch?");
  });

  test("r during a paused operation is blocked before the confirm modal", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedMergeConflict(repo); // repo is mid-merge: activity != normal
    harness = await launchApp(repo);
    await harness.waitForText("MERGING");

    await harness.press("3");
    await harness.press("r");
    await harness.waitForText("finish the current operation first");
    expect(harness.screen()).not.toContain("Rebase branch?");
  });

  test("a conflicting rebase pauses; x aborts back to the original tip", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("checkout -qb feature");
    repo.write("README.md", "# fixture FEATURE\n");
    repo.git('commit -qam "feature readme"');
    repo.git("checkout -q main");
    repo.write("README.md", "# fixture MAIN\n");
    repo.git('commit -qam "main readme"');
    repo.git("checkout -q feature");
    harness = await launchApp(repo);
    await harness.waitForText("feature readme");

    await selectBranch("main");
    await harness.press("r");
    await harness.waitForText("Rebase branch?");
    await harness.press("y");
    // Both branches rewrote README.md: the replay conflicts and pauses.
    await harness.waitForText("conflict — resolve files");
    await harness.waitForText("REBASING");

    // The lens labels stay truthful through the ours/theirs swap a rebase
    // performs: git's own markers name HEAD (the rebase target — main's
    // content) as current, and the replayed commit as incoming.
    await harness.press("2");
    await harness.waitForText("⊖ HEAD");
    const paused = harness.screen();
    expect(paused).toContain("(FEATURE README)"); // incoming = sha (subject)
    expect(paused).toContain("# fixture MAIN");
    expect(paused).toContain("# fixture FEATURE");

    await harness.press("x");
    await harness.waitForText("Abort rebasing?");
    await harness.press("y");
    await harness.waitForText("aborted rebasing");
    await harness.waitForGone("REBASING");
    // The branch tip is untouched after the abort.
    expect(repo.git("log -1 --format=%s").trim()).toBe("feature readme");
  });

  test("P pushes to a real bare remote", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const remote = path.join(repo.root, "..", `remote-${path.basename(repo.root)}.git`);
    // -b main: keep the bare remote's HEAD machine-independent (CI runners
    // default to master; a pushed main would leave HEAD dangling).
    execSync(`git init -q -b main --bare ${JSON.stringify(remote)}`);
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

describe("tags panel", () => {
  // Reach the Tags tab: 3 focuses the branches slot, ] ] cycles past remotes.
  const openTags = async () => {
    await harness!.press("3");
    await harness!.press("]");
    await harness!.press("]");
    await harness!.waitForText("no tags");
  };

  test("] cycles the branches slot through remotes to tags and [ cycles back", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedTag(repo, "v1.0");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    expect(harness.screen()).toContain("main");
    await harness.press("]");
    await harness.waitForText("no remotes"); // lazygit's middle tab
    await harness.press("]");
    await harness.waitForText("v1.0");
    await harness.press("[");
    await harness.waitForText("no remotes");
    await harness.press("[");
    await harness.waitForText("main");
  });

  test("tab into the branches slot lands on the tab it is showing, not the slot id", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedTag(repo, "v1.0");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.press("]");
    await harness.press("]"); // Tags is now the slot's tab
    await harness.waitForText("v1.0");
    await harness.press("2"); // leave for files
    await harness.press("TAB"); // …and Tab back into the branches slot

    // Focus must follow the DISPLAYED tab. Landing on the slot id would leave
    // the tags list on screen under the branches key context, where d deletes a
    // branch the user cannot see.
    await harness.waitForText("v1.0 — recent commits");
    expect(harness.screen()).toContain("g reset to");
    expect(harness.screen()).not.toContain("rebase onto");
  });

  test("n creates a lightweight tag — enter on the name is the whole flow", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await openTags();
    await harness.press("n");
    await harness.waitForText("New tag on HEAD");
    await harness.type("v0.1.0");
    await harness.press("RETURN");
    await harness.waitForText("created v0.1.0");

    expect(repo.git("tag -l").trim()).toBe("v0.1.0");
    // A lightweight tag's ref resolves straight to the commit.
    expect(repo.git("cat-file -t v0.1.0").trim()).toBe("commit");
  });

  test("tab to the message field makes it an annotated tag", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await openTags();
    await harness.press("n");
    await harness.waitForText("New tag on HEAD");
    await harness.type("v0.2.0");
    await harness.press("TAB");
    await harness.type("the release notes");
    await harness.press("s", { ctrl: true });
    await harness.waitForText("created v0.2.0");

    expect(repo.git("cat-file -t v0.2.0").trim()).toBe("tag");
    expect(repo.git("tag -l --format='%(contents)' v0.2.0")).toContain("the release notes");
  });

  test("esc cancels without creating a tag", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await openTags();
    await harness.press("n");
    await harness.waitForText("New tag on HEAD");
    await harness.type("v9.9.9");
    await harness.press("ESCAPE");
    await harness.waitForText("no tags");

    expect(repo.git("tag -l").trim()).toBe("");
  });

  test("space checks out a tag, and the branches tab then shows the detached HEAD", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "later.txt", "l\n", "later work");
    // Tag the FIRST commit so checking it out visibly moves HEAD.
    const first = repo.git("rev-parse HEAD~1").trim();
    seedTag(repo, "v1.0", undefined, first);
    harness = await launchApp(repo);
    await harness.waitForText("later work");

    await harness.press("3");
    await harness.press("]");
    await harness.press("]");
    await harness.waitForText("v1.0");
    await harness.press(" ");
    await harness.waitForText("checked out v1.0 (detached)");

    expect(repo.git("rev-parse HEAD").trim()).toBe(first);
    // The end-to-end proof of the detached port: the stand-in row appears,
    // labelled with the tag the way git labels it.
    await harness.press("[");
    await harness.press("[");
    await harness.waitForText("(HEAD detached at v1.0)");
  });

  test("d deletes the selected tag through the confirm modal", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedTag(repo, "doomed");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.press("]");
    await harness.press("]");
    await harness.waitForText("doomed");
    await harness.press("d");
    await harness.waitForText("Delete tag?");
    await harness.press("y");
    await harness.waitForText("deleted doomed");

    expect(repo.git("tag -l").trim()).toBe("");
  });

  test("branch-only actions refuse on the detached stand-in row", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedTag(repo, "v1.0");
    repo.git("checkout -q --detach v1.0");
    harness = await launchApp(repo);
    await harness.waitForText("(HEAD detached at v1.0)");

    await harness.press("3");
    await harness.press("<"); // the stand-in sorts first
    // It is not a ref: renaming would run `git branch -m <sha>` and surface a
    // raw git error, and neither action should open a modal.
    await harness.type("R");
    await harness.waitForText("not a branch — nothing to rename");
    expect(harness.screen()).not.toContain("Rename ");

    await harness.press("d");
    await harness.waitForText("not a branch — nothing to delete");
    expect(harness.screen()).not.toContain("Delete branch?");
  });

  test("P with two remotes opens the picker and pushes the tag where it says", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedTag(repo, "v1.0");
    const origin = seedBareRemote(repo, "origin");
    const fork = seedBareRemote(repo, "fork");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.press("]");
    await harness.press("]");
    await harness.waitForText("v1.0");
    await harness.type("P");
    await harness.waitForText("Push v1.0 to which remote?");
    await harness.press("j"); // origin sorts first; pick fork
    await harness.press("RETURN");
    await harness.waitForText("pushed v1.0 to fork");

    expect(execSync("git tag -l", { cwd: fork, encoding: "utf8" }).trim()).toBe("v1.0");
    expect(execSync("git tag -l", { cwd: origin, encoding: "utf8" }).trim()).toBe("");
  });

  test("d with one remote offers the local/remote/both menu; both deletes both sides", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedTag(repo, "v1.0");
    const origin = seedBareRemote(repo, "origin");
    repo.git("push -q origin refs/tags/v1.0");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.press("]");
    await harness.press("]");
    await harness.waitForText("v1.0");
    await harness.press("d");
    await harness.waitForText("delete locally and from remote");
    await harness.press("j");
    await harness.press("j");
    await harness.press("RETURN"); // both — the single remote skips the picker
    await harness.waitForText("Delete tag?");
    await harness.press("y");
    await harness.waitForText("deleted v1.0 (local + origin)");

    expect(repo.git("tag -l").trim()).toBe("");
    expect(execSync("git tag -l", { cwd: origin, encoding: "utf8" }).trim()).toBe("");
  });

  test("a double Enter cannot blow through the delete menu into the confirm", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedTag(repo, "v1.0");
    seedBareRemote(repo, "origin");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.press("]");
    await harness.press("]");
    await harness.waitForText("v1.0");
    await harness.press("d");
    await harness.waitForText("delete locally and from remote");
    await harness.press("RETURN"); // picks "delete locally", opens the confirm
    await harness.waitForText("Delete v1.0 locally.");
    await harness.press("RETURN"); // the repeat Enter must be INERT (requireYes)
    expect(harness.screen()).toContain("Delete v1.0 locally.");
    expect(repo.git("tag -l").trim()).toBe("v1.0");

    await harness.press("y");
    await harness.waitForText("deleted v1.0");
    expect(repo.git("tag -l").trim()).toBe("");
  });

  test("T on a commit tags that commit, not HEAD", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "later.txt", "l\n", "later work");
    const first = repo.git("rev-parse HEAD~1").trim();
    harness = await launchApp(repo);
    await harness.waitForText("later work");

    await harness.press("4"); // commits panel
    await harness.press("<");
    await harness.press("j"); // the older commit
    await harness.type("T");
    await harness.waitForText("New tag on ");
    await harness.type("v-old");
    await harness.press("RETURN");
    await harness.waitForText("created v-old");

    expect(repo.git("rev-parse v-old^{commit}").trim()).toBe(first);
  });
});

describe("command log", () => {
  test("@ shows the strip; mutations stream their commands, reads never appear", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("src/app.ts", "const changed = 1;\n");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    // Hidden by default: no strip chrome anywhere.
    expect(harness.screen()).not.toContain("Command log");

    await harness.type("@");
    await harness.waitForText("show command log");
    await harness.press("RETURN");
    await harness.waitForText("commands stage runs appear here");

    // A real mutation streams its action line + the exact git command.
    await harness.press("2");
    await harness.press(" ");
    await harness.waitForText("git add -- src/app.ts");
    expect(repo.git("diff --cached --name-only")).toContain("src/app.ts");

    // The refresh that followed ran plenty of reads (status, for-each-ref,
    // log) — none of them may reach the log.
    expect(harness.screen()).not.toContain("for-each-ref");
    expect(harness.screen()).not.toContain("porcelain");
  });

  test("focus isolates the keys; esc returns; hide removes the strip", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    // TWO dirty files so the files panel has rows: the isolation assertion
    // below is only load-bearing if a leaked j would visibly move a selection.
    repo.write("src/app.ts", "const changed = 1;\n");
    repo.write("README.md", "# changed\n");
    // commandLog: true — the config default puts the strip up at startup.
    harness = await launchApp(repo, { commandLog: true });
    await harness.waitForText("commands stage runs appear here");
    await harness.waitForText("1/2"); // files panel populated, row 1 selected

    await harness.type("@");
    await harness.waitForText("focus command log");
    await harness.press("j");
    await harness.press("RETURN");
    // The isolated cmdlog context owns the footer now.
    await harness.waitForText("top/bottom");
    // j must scroll the log, not move the files-panel selection.
    await harness.press("j");
    expect(harness.screen()).toContain("1/2");

    await harness.press("ESCAPE");
    // Back to the panel chain: the footer regained the files-panel hints.
    await harness.waitForText("stage/unstage");

    await harness.type("@");
    await harness.waitForText("hide command log");
    await harness.press("RETURN");
    await harness.waitForGone("commands stage runs appear here");
  });
});

describe("paper-cut batch (lazygit parity)", () => {
  // The ctrl+w toggle flips MODULE state in core/diffs: a test failing
  // between its two presses must not leak "hide whitespace" into later tests.
  afterEach(() => {
    setIgnoreWhitespace(false);
  });

  test("w commits through a failing pre-commit hook; plain c cannot", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    // Pin hooksPath so an ambient global core.hooksPath can't bypass the hook.
    repo.git("config core.hooksPath .git/hooks");
    const hookDir = path.join(repo.root, ".git", "hooks");
    fs.mkdirSync(hookDir, { recursive: true });
    fs.writeFileSync(path.join(hookDir, "pre-commit"), "#!/bin/sh\nexit 1\n");
    fs.chmodSync(path.join(hookDir, "pre-commit"), 0o755);
    repo.write("src/app.ts", "const changed = 1;\n");
    repo.git("add -A");
    harness = await launchApp(repo);
    await harness.waitForText("1 staged");

    // The hook blocks a plain commit (the modal stays open on failure).
    await harness.press("2");
    await harness.press("c");
    await harness.waitForText("Commit 1 staged file");
    await harness.type("blocked");
    await harness.press("s", { ctrl: true });
    await harness.waitForText("✗");
    await harness.press("ESCAPE");
    // Await esc's observable before the next key (the alt-chord merge hazard).
    await harness.waitForGone("Commit 1 staged file");

    // w: prefilled WIP, --no-verify, and the title says hooks are skipped.
    await harness.press("w");
    await harness.waitForText("hooks skipped");
    expect(harness.screen()).toContain("WIP");
    await harness.press("s", { ctrl: true });
    await harness.waitForText("committed: WIP");
    expect(repo.git("log --format=%s -1").trim()).toBe("WIP");
  });

  test("i on a tracked file confirms, then unindexes and ignores it", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("README.md", "# changed\n"); // a tracked file with a visible row
    harness = await launchApp(repo);
    await harness.waitForText("README.md");

    await harness.press("2");
    await harness.press("i");
    await harness.waitForText("add to .gitignore");
    await harness.press("RETURN"); // .gitignore (item 1)
    await harness.waitForText("Ignore tracked file?");
    await harness.press("y");
    await harness.waitForText("ignored README.md");

    expect(repo.git("ls-files README.md").trim()).toBe("");
    expect(fs.readFileSync(path.join(repo.root, ".gitignore"), "utf8")).toContain("/README.md");
    expect(fs.existsSync(path.join(repo.root, "README.md"))).toBe(true);
  });

  test("- checks out the previous branch from the branches panel", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("checkout -qb feature");
    harness = await launchApp(repo);
    await harness.waitForText("feature");

    await harness.press("3");
    await harness.press("-");
    await harness.waitForText("checked out main");
    expect(repo.git("branch --show-current").trim()).toBe("main");
  });

  test(": runs an ad-hoc shell command in the repo root", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.type(":");
    await harness.waitForText("Shell command");
    await harness.type("touch from-shell.txt");
    await harness.press("RETURN");
    await harness.waitForText("command finished");
    expect(fs.existsSync(path.join(repo.root, "from-shell.txt"))).toBe(true);
  });

  test("} and { nudge the diff context for the session, clamping at 0", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.type("}");
    await harness.waitForText("diff context: 4 lines");
    // Down through the floor: 4 → 0 in four presses, then one more { must
    // not go negative (the clamp swallows it — still 0 on a later }).
    for (const expected of ["3", "2", "1", "0"]) {
      await harness.type("{");
      await harness.waitForText(`diff context: ${expected} line`);
    }
    await harness.type("{");
    await harness.type("}");
    await harness.waitForText("diff context: 1 line");
  });

  test("ctrl+w hides whitespace-only changes in the diff view", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("README.md", "#  fixture\n"); // whitespace-only edit
    harness = await launchApp(repo);
    // The working-tree overview shows the whitespace-only hunk.
    await harness.waitForText("#  fixture");

    await harness.press("w", { ctrl: true });
    await harness.waitForText("hiding whitespace changes");
    await harness.waitForGone("#  fixture");

    await harness.press("w", { ctrl: true });
    await harness.waitForText("showing whitespace changes");
    await harness.waitForText("#  fixture");
  });

  test("e opens the resolved editor on the file; staging e passes the cursor line", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    // A fake editor recording its argv, installed as repo-local core.editor
    // (the top of the guess chain, so ambient $EDITOR can't interfere). Both
    // files live OUTSIDE the repo so they never show up as untracked rows.
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "stage-fake-editor-"));
    const marker = path.join(outside, "editor-args.txt");
    const fake = path.join(outside, "fake-editor.sh");
    fs.writeFileSync(fake, `#!/bin/sh\necho "$@" > ${JSON.stringify(marker)}\n`);
    fs.chmodSync(fake, 0o755);
    repo.git(`config core.editor ${JSON.stringify(fake)}`);
    repo.write("src/app.ts", "const changed = 1;\n");
    harness = await launchApp(repo);
    await harness.waitForText("src/app.ts");

    // The handler resolves the editor asynchronously (a real `git config`
    // spawn) — poll the marker instead of trusting one settled frame.
    const markerContent = async (expected: string) => {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (fs.existsSync(marker) && fs.readFileSync(marker, "utf8").trim() === expected) {
          return fs.readFileSync(marker, "utf8").trim();
        }
        await Bun.sleep(20);
      }
      return fs.existsSync(marker) ? fs.readFileSync(marker, "utf8").trim() : "<no marker>";
    };

    await harness.press("2");
    await harness.press("e");
    expect(await markerContent("-- src/app.ts")).toBe("-- src/app.ts");

    // The staging editor's e edits at the CURSOR's line. "other side" is a
    // staging-only footer hint — "@@" already shows in the browse diff, so it
    // can't prove the editor opened.
    await harness.press("RETURN");
    await harness.waitForText("other side");
    await harness.press("j"); // off the hunk header onto its first line
    await harness.press("e");
    expect(await markerContent("+1 -- src/app.ts")).toBe("+1 -- src/app.ts");
    fs.rmSync(outside, { recursive: true, force: true });
  });
});

describe("custom patch building", () => {
  /** base → target (adds ALPHA+OMEGA) → tip, and the app parked on the log. */
  const seedPatchRepo = () => {
    const repo = createFixtureRepo();
    seedCommit(repo, "a.txt", "one\ntwo\nthree\n", "base");
    seedCommit(repo, "a.txt", "one\nALPHA\ntwo\nthree\nOMEGA\n", "target adds two lines");
    seedCommit(repo, "b.txt", "unrelated\n", "tip");
    return repo;
  };

  test("select one line of an old commit, remove it from that commit", async () => {
    const repo = seedPatchRepo();
    harness = await launchApp(repo);
    await harness.waitForText("target adds two lines");

    await harness.press("4"); // commits panel: tip / target / base
    await harness.press("j"); // the target commit
    await harness.press("p", { ctrl: true });
    await harness.waitForText("Custom patch @"); // the file picker
    await harness.waitForText("a.txt");
    await harness.press("RETURN"); // line editor
    await harness.waitForText("toggle lines");
    await harness.press("j");
    await harness.press("j"); // the +ALPHA row (header, context, +ALPHA)
    await harness.press(" ");
    await harness.press("p", { ctrl: true });
    await harness.waitForText("remove from commit");
    for (let step = 0; step < 3; step += 1) {
      await harness.press("j");
    }
    // Never fire a destructive pick by COUNT alone: prove the cursor sits on
    // the intended item first (menu items may be reordered/gated later).
    await harness.waitForText("▌ remove from commit");
    await harness.press("RETURN");
    await harness.waitForText("removed patch from");

    // The rewritten target lost ALPHA, kept OMEGA; the tip survived.
    expect(repo.git("show HEAD~1:a.txt")).toBe("one\ntwo\nthree\nOMEGA\n");
    expect(repo.git("log --format=%s -1").trim()).toBe("tip");
    expect(repo.git("status --porcelain").trim()).toBe("");
  });

  test("esc keeps the patch (indicator + guard); reset clears it", async () => {
    const repo = seedPatchRepo();
    harness = await launchApp(repo);
    await harness.waitForText("target adds two lines");

    await harness.press("4");
    await harness.press("j");
    await harness.press("p", { ctrl: true });
    await harness.waitForText("a.txt");
    await harness.press(" "); // whole file into the patch
    // A real `git diff` spawn sits on this toggle's critical path (the file's
    // patch is lazy-loaded on first touch). CI's starved shared runner can
    // leave it unresolved past the default 60-pass poll window — hence the
    // generous budget, paired with CI's raised --timeout so the poll has room
    // to actually be spent before the per-test ceiling. Flaked once in CI at
    // 200 (passed on rerun); never locally.
    await harness.waitForText("●", 300); // the async toggle landed (glyph = whole)
    await harness.press("ESCAPE");
    // Await the EXIT observable (the picker footer leaving) before the next
    // key — and the patch SURVIVED: the commits panel indicator stays.
    await harness.waitForGone("toggle file");
    await harness.waitForText("patch @");

    // History rewrites are guarded off while a patch is active.
    await harness.press("d");
    await harness.waitForText("custom patch active");
    expect(harness.screen()).not.toContain("Drop commit?");

    // ctrl+p on the same commit REOPENS the picker (building continues);
    // ctrl+p inside is the options menu, whose first item resets. The pane
    // TITLE is the observable — the guard notice above owns the footer line
    // for its 3s, so footer hints can't be waited on here.
    await harness.press("p", { ctrl: true });
    await harness.waitForText("Custom patch @");
    await harness.press("p", { ctrl: true });
    await harness.waitForText("reset the custom patch");
    await harness.press("RETURN");
    await harness.waitForText("custom patch reset");
    await harness.waitForGone("patch @");
  });
});

describe("history editing", () => {
  test("r rewords HEAD through the prefilled modal", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.press("r");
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
    seedCommit(repo, "second.txt", "x\n", "droppable");
    harness = await launchApp(repo);
    await harness.waitForText("droppable");

    await harness.press("4");
    await harness.press("<"); // newest (droppable)
    await harness.press("d");
    await harness.waitForText("Drop commit?");
    await harness.press("y");
    await harness.waitForText("dropped");
    expect(repo.git("log --format=%s")).not.toContain("droppable");
    expect(fs.existsSync(path.join(repo.root, "second.txt"))).toBe(false);
  });

  test("A amends the staged changes into an older commit", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo); // "initial commit" with src/app.ts
    seedCommit(repo, "later.txt", "later\n", "later commit");
    // Stage a change that belongs in the initial commit.
    repo.write("src/app.ts", "const amended = 1;\n");
    repo.git("add src/app.ts");
    harness = await launchApp(repo);
    await harness.waitForText("later commit");

    await harness.press("4");
    await harness.press(">"); // oldest row = initial commit
    await harness.type("A");
    await harness.waitForText("Amend into commit?");
    await harness.press("y");
    await harness.waitForText("amended staged changes into");
    // Same history shape, change inside the OLDER commit's tree, clean index.
    expect(repo.git("log --format=%s").trim().split("\n")).toEqual([
      "later commit",
      "initial commit",
    ]);
    expect(repo.git("show HEAD^:src/app.ts")).toContain("const amended = 1;");
    expect(repo.git("status --porcelain").trim()).toBe("");
  });

  test("A with nothing staged is a notice, not a broken rebase", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.type("A");
    await harness.waitForText("nothing staged");
    expect(harness.screen()).not.toContain("Amend into commit?");
  });

  test("y yanks the selected commit sha (notice; clipboard is TTY-only)", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.press("y");
    // The notice names the exact short sha of the selected commit.
    await harness.waitForText(`yanked ${repo.git("rev-parse --short HEAD").trim()}`);
  });

  test("g opens the reset menu with a marked-destructive hard option", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.press("g");
    const frame = await harness.waitForText("Reset main to");
    expect(frame).toContain("keep changes staged");
    expect(frame).toContain("DISCARD all changes");
    await harness.press("ESCAPE");
    await harness.waitForGone("Reset main to");
  });
});

describe("remotes panel", () => {
  // Reach the Remotes tab: 3 focuses the branches slot, ] cycles once.
  const openRemotes = async () => {
    await harness!.press("3");
    await harness!.press("]");
  };

  test("a lone remote auto-expands; checkout menu creates a tracking branch", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedBareRemote(repo, "origin");
    repo.git("push -q origin main:incoming");
    repo.git("fetch -q origin");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await openRemotes();
    // Auto-expanded: the branch row is visible with no toggling.
    await harness.waitForText("incoming");
    // Same-second fixture commits make branch order nondeterministic: select
    // by filter, never by position (the recorded TUI-test hazard).
    await harness.press("/");
    await harness.type("incoming");
    await harness.press("RETURN");
    // The branch-row preview is the remote branch's log.
    await harness.waitForText("origin/incoming — recent commits");
    await harness.press(" ");
    await harness.waitForText("Checkout origin/incoming");
    await harness.press("RETURN"); // "new local branch incoming" is the first row
    await harness.waitForText("switched to new branch incoming");

    expect(repo.git("branch --show-current").trim()).toBe("incoming");
    // --track was explicit, so the upstream is set regardless of config.
    expect(repo.git("rev-parse --abbrev-ref incoming@{upstream}").trim()).toBe("origin/incoming");
  });

  test("checkout offers detached HEAD as the second option", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedBareRemote(repo, "origin");
    repo.git("push -q origin main:incoming");
    repo.git("fetch -q origin");
    const sha = repo.git("rev-parse HEAD").trim();
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await openRemotes();
    await harness.press("/");
    await harness.type("incoming");
    await harness.press("RETURN");
    await harness.press(" ");
    await harness.waitForText("Checkout origin/incoming");
    await harness.press("j");
    await harness.press("RETURN");
    await harness.waitForText("checked out origin/incoming (detached)");

    expect(repo.git("rev-parse HEAD").trim()).toBe(sha);
    expect(repo.git("branch --show-current").trim()).toBe("");
  });

  test("several remotes start collapsed; space expands; d removes a remote", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedBareRemote(repo, "origin");
    seedBareRemote(repo, "fork");
    repo.git("push -q origin main:special-branch");
    repo.git("fetch -q origin");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await openRemotes();
    await harness.waitForText("fork");
    // Collapsed by default with several remotes: no branch rows yet.
    expect(harness.screen()).not.toContain("special-branch");

    // origin sorts first, so the initial selection sits on it.
    await harness.press(" ");
    await harness.waitForText("special-branch");

    await harness.press("d");
    await harness.waitForText("Remove remote?");
    await harness.press("y");
    await harness.waitForText("removed remote origin");
    expect(repo.git("remote").trim()).toBe("fork");
  });

  test("n on the empty panel adds a remote and fetches its branches", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    // A bare repo NOT yet registered: the app's add flow does that itself.
    const other = createFixtureRepo();
    seedBasicRepo(other);
    other.git("branch upstream-work");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await openRemotes();
    await harness.waitForText("no remotes");
    await harness.press("n");
    await harness.waitForText("New remote name");
    await harness.type("upstream");
    await harness.press("RETURN");
    await harness.waitForText("URL for upstream");
    await harness.type(other.root);
    await harness.press("RETURN");
    await harness.waitForText("added remote upstream");

    expect(repo.git("remote").trim()).toBe("upstream");
    // The add flow fetched, so the branches are already listed (auto-expanded).
    await harness.waitForText("upstream-work");
    other.dispose();
  });

  test("d on a branch row deletes the branch ON the remote", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const origin = seedBareRemote(repo, "origin");
    repo.git("push -q origin main");
    repo.git("push -q origin main:doomed");
    repo.git("fetch -q origin");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await openRemotes();
    await harness.press("/");
    await harness.type("doomed");
    await harness.press("RETURN");
    await harness.press("d");
    await harness.waitForText("Delete remote branch?");
    await harness.press("y");
    await harness.waitForText("deleted origin/doomed");

    const remoteBranches = execSync("git branch", { cwd: origin, encoding: "utf8" });
    expect(remoteBranches).not.toContain("doomed");
    expect(remoteBranches).toContain("main");
  });

  test("background auto-fetch surfaces the remote's advance without pressing f", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const origin = seedBareRemote(repo, "origin");
    repo.git("push -q -u origin main");
    // Advance the remote from a SECOND clone: only a fetch can learn of it.
    // Cleanup chains into the fixture's dispose so a failed wait can't leak it.
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "stage-autofetch-other-"));
    const disposeRepo = repo.dispose;
    repo.dispose = () => {
      fs.rmSync(other, { recursive: true, force: true });
      disposeRepo();
    };
    execSync(`git clone -q ${JSON.stringify(origin)} ${JSON.stringify(other)}`);
    execSync("git config user.email t@t && git config user.name t", {
      cwd: other,
      shell: "/bin/sh",
    });
    fs.writeFileSync(path.join(other, "advance.txt"), "x\n");
    execSync("git add -A && git commit -qm advance && git push -q origin main", {
      cwd: other,
      shell: "/bin/sh",
    });

    harness = await launchApp(repo, { autoFetch: true, autoFetchInterval: 1 });
    // The behind marker can only come from the fetch the app ran itself —
    // no key was ever pressed. Status panel and branch row both render ↓1.
    await harness.waitForText("↓1", 200);
    expect(repo.git("rev-parse origin/main").trim()).not.toBe(repo.git("rev-parse main").trim());
  });

  test("e edits the remote's name and URL through chained inputs", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedBareRemote(repo, "origin");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await openRemotes();
    await harness.waitForText("origin");
    await harness.press("e");
    await harness.waitForText("Rename remote origin");
    // Replace the prefilled name wholesale.
    for (let i = 0; i < "origin".length; i += 1) {
      await harness.press("BACKSPACE");
    }
    await harness.type("upstream");
    await harness.press("RETURN");
    await harness.waitForText("URL for upstream");
    // Replace the prefilled URL too, so setRemoteUrl is exercised for real.
    const oldUrl = repo.git("remote get-url origin").trim();
    for (let i = 0; i < oldUrl.length; i += 1) {
      await harness.press("BACKSPACE");
    }
    await harness.type("https://example.com/renamed.git");
    await harness.press("RETURN");
    await harness.waitForText("updated remote upstream");

    expect(repo.git("remote").trim()).toBe("upstream");
    expect(repo.git("remote get-url upstream").trim()).toBe("https://example.com/renamed.git");
  });
});

describe("paper cuts: fast-forward, stash menu, universal yank", () => {
  test("f fast-forwards a behind branch without checking it out", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const origin = seedBareRemote(repo, "origin");
    repo.git("push -q -u origin main");
    repo.git("checkout -qb feature");
    seedCommit(repo, "feat.txt", "f\n", "feature work");
    repo.git("push -q -u origin feature");
    // Advance feature on the remote from a second clone…
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "stage-ff-other-"));
    const disposeRepo = repo.dispose;
    repo.dispose = () => {
      fs.rmSync(other, { recursive: true, force: true });
      disposeRepo();
    };
    execSync(`git clone -q ${JSON.stringify(origin)} ${JSON.stringify(other)}`);
    execSync(
      "git config user.email t@t && git config user.name t && git checkout -q feature && echo more >> feat.txt && git commit -qam remote-advance && git push -q",
      { cwd: other, shell: "/bin/sh" },
    );
    // …and sit back on main knowing about it (fetched, behind 1).
    repo.git("checkout -q main");
    repo.git("fetch -q origin");
    harness = await launchApp(repo);
    // Sync on the ↓1 TRACK GLYPH, not a commit subject: the main-pane log
    // races the panel-data refresh, and the handler reads the panel's data —
    // a subject match can fire while the branch row still lacks its track.
    await harness.waitForText("↓1");

    await harness.press("3");
    await harness.press("/");
    await harness.type("feature");
    await harness.press("RETURN");
    await harness.press("f");
    await harness.waitForText("fast-forwarded feature to origin/feature");

    expect(repo.git("rev-parse feature").trim()).toBe(repo.git("rev-parse origin/feature").trim());
    expect(repo.git("branch --show-current").trim()).toBe("main"); // stayed put
  });

  test("f refuses an up-to-date branch and one with commits to push", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedBareRemote(repo, "origin");
    repo.git("push -q -u origin main");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.press("f");
    await harness.waitForText("main is already up to date");

    seedCommit(repo, "ahead.txt", "a\n", "unpushed work");
    // Same sync rule as above: wait for the ↑1 glyph the guard actually reads.
    await harness.waitForText("↑1");
    await harness.press("f");
    await harness.waitForText("main has commits to push");
  });

  test("S offers the stash variants; staged-only leaves the worktree edit", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("staged.txt", "s\n");
    repo.git("add staged.txt");
    repo.write("src/app.ts", "worktree edit\n");
    harness = await launchApp(repo);
    await harness.waitForText("staged.txt");

    await harness.press("2");
    await harness.type("S");
    await harness.waitForText("Stash options");
    await harness.waitForText("stash staged only");
    await harness.press("j");
    await harness.press("j");
    await harness.press("j"); // 4th row: staged only
    await harness.press("RETURN");
    await harness.waitForText("stash staged only"); // the message input's title
    await harness.press("RETURN"); // empty message
    await harness.waitForText("stashed staged changes");

    expect(repo.git("stash list").trim()).not.toBe("");
    expect(repo.git("diff --cached --name-only").trim()).toBe("");
    expect(fs.readFileSync(path.join(repo.root, "src/app.ts"), "utf8")).toBe("worktree edit\n");
  });

  test("y yanks the registry text in branches, stash, and files", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("src/app.ts", "dirty\n");
    repo.git("stash push -q -m parked");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.press("y");
    await harness.waitForText("yanked main");

    await harness.press("5");
    await harness.press("y");
    await harness.waitForText("yanked stash@{0}");

    // Commits keeps its bespoke sha yank (shadows the registry row).
    await harness.press("4");
    await harness.press("y");
    await harness.waitForText(`yanked ${repo.git("rev-parse --short HEAD").trim()}`);
  });
});

describe("find fixup base (ctrl+f)", () => {
  test("jumps the commits panel to the staged changes' owner", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("src/app.ts", "const alpha = 2;\n");
    repo.git("commit -qam 'edit alpha'");
    const target = repo.git("rev-parse --short HEAD").trim();
    seedCommit(repo, "later.txt", "l\n", "later work");
    // Re-edit the line "edit alpha" owns, and stage it.
    repo.write("src/app.ts", "const alpha = 3;\n");
    repo.git("add src/app.ts");
    harness = await launchApp(repo);
    await harness.waitForText("later work");

    await harness.press("2"); // fires from the FILES context binding
    await harness.press("f", { ctrl: true });
    await harness.waitForText(`base ${target}`);
    await harness.waitForText("A amends staged into it");
    // The commits panel is FOCUSED with the base row under the cursor — the
    // position marker only renders on the focused panel. (The footer hint
    // text is hidden behind the notice; the recorded footer-owning hazard.)
    expect(harness.screen()).toContain("[4] Commits");
    expect(harness.screen()).toContain("2/3");
  });

  test("a commits filter that hides the base clears, and the cursor lands ON the base", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("src/app.ts", "const alpha = 2;\n");
    repo.git("commit -qam 'edit alpha'");
    const target = repo.git("rev-parse --short HEAD").trim();
    seedCommit(repo, "later.txt", "l\n", "later work xx");
    seedCommit(repo, "later2.txt", "l\n", "more work xx");
    repo.write("src/app.ts", "const alpha = 3;\n");
    repo.git("add src/app.ts");
    harness = await launchApp(repo);
    await harness.waitForText("more work xx");

    // Narrow commits to rows that EXCLUDE the base, then find it.
    await harness.press("4");
    await harness.press("/");
    await harness.type("xx");
    await harness.press("RETURN");
    await harness.press("f", { ctrl: true });
    await harness.waitForText(`base ${target}`);

    // The cursor sits on the BASE row, not one row off (the restoreSelection
    // remap bug): A's confirm must name the base sha.
    await harness.type("A");
    await harness.waitForText("Amend into commit?");
    await harness.waitForText(`into ${target}`);
    await harness.press("ESCAPE");
  });

  test("ambiguous staged changes refuse with the candidate list", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("src/app.ts", "const alpha = 2;\nconst bravo = 1;\n");
    repo.git("commit -qam 'first edit'");
    repo.write("src/app.ts", "const alpha = 2;\nconst bravo = 2;\n");
    repo.git("commit -qam 'second edit'");
    repo.write("src/app.ts", "const alpha = 9;\nconst bravo = 9;\n");
    repo.git("add src/app.ts");
    harness = await launchApp(repo);
    await harness.waitForText("second edit");

    await harness.press("4"); // the commits-context binding, same id
    await harness.press("f", { ctrl: true });
    await harness.waitForText("span 2 commits");
  });

  test("nothing staged refuses", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("src/app.ts", "unstaged\n");
    harness = await launchApp(repo);
    await harness.waitForText("src/app.ts");

    await harness.press("2");
    await harness.press("f", { ctrl: true });
    await harness.waitForText("nothing staged");
  });
});

describe("reflog undo", () => {
  test("z undoes a commit as a soft reset; the changes come back staged", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "b.txt", "b\n", "add b");
    harness = await launchApp(repo);
    await harness.waitForText("add b");

    await harness.press("z");
    await harness.waitForText("Undo?");
    await harness.waitForText("Soft-reset to");
    await harness.press("y");
    await harness.waitForText("undone");

    expect(repo.git("log --format=%s").trim()).toBe("initial commit");
    // Soft: b.txt is staged again, not lost.
    expect(repo.git("diff --cached --name-only").trim()).toBe("b.txt");
  });

  test("z after a range drop restores the commits via ONE hard reset", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "b.txt", "b\n", "add b");
    seedCommit(repo, "c.txt", "c\n", "add c");
    harness = await launchApp(repo);
    await harness.waitForText("add c");

    // Drop a 2-commit span (the multi-select arc), then undo the whole rebase.
    await harness.press("4");
    await harness.press("<");
    await harness.press("v");
    await harness.press("j");
    await harness.waitForText("2 selected");
    await harness.press("d");
    await harness.waitForText("Drop commits?");
    await harness.press("y");
    await harness.waitForText("dropped 2 commits");
    expect(repo.git("log --format=%s").trim()).toBe("initial commit");

    await harness.press("z");
    await harness.waitForText("Undo?");
    await harness.waitForText("Hard-reset to");
    await harness.press("y");
    await harness.waitForText("undone");
    expect(repo.git("log --format=%s").trim().split("\n")).toEqual([
      "add c",
      "add b",
      "initial commit",
    ]);
    expect(fs.existsSync(path.join(repo.root, "c.txt"))).toBe(true);
  });

  test("z undoes a checkout; Z redoes it", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("checkout -qb feature");
    harness = await launchApp(repo);
    await harness.waitForText("feature");

    await harness.press("z");
    await harness.waitForText("Check out main.");
    await harness.press("y");
    await harness.waitForText("undone");
    expect(repo.git("branch --show-current").trim()).toBe("main");

    await harness.type("Z");
    await harness.waitForText("Check out feature.");
    await harness.press("y");
    await harness.waitForText("redone");
    expect(repo.git("branch --show-current").trim()).toBe("feature");
  });

  test("repeated z unwinds one action at a time", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "b.txt", "b\n", "add b");
    seedCommit(repo, "c.txt", "c\n", "add c");
    harness = await launchApp(repo);
    await harness.waitForText("add c");

    await harness.press("z");
    await harness.waitForText("Undo?");
    await harness.press("y");
    await harness.waitForText("undone");
    await harness.waitForGone("Undo?");

    await harness.press("z");
    await harness.waitForText("Undo?");
    await harness.press("y");
    // Both commits unwound, one per keypress.
    await harness.waitForText("initial commit");
    expect(repo.git("log --format=%s").trim()).toBe("initial commit");
  });

  test("a conflicting autostash restore shows the ⚠ done-but tone, stash kept", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    // The commit to be restored rewrites src/app.ts; the dirty edit rewrites
    // it too — the post-undo pop cannot apply cleanly.
    repo.write("src/app.ts", "committed change\n");
    repo.git("commit -qam rewrite-app");
    const before = repo.git("rev-parse HEAD").trim();
    harness = await launchApp(repo);
    await harness.waitForText("rewrite-app");

    // Drop the commit (a rebase — undoable by hard reset), then dirty the
    // same file so the autostash overlaps what the undo restores.
    await harness.press("4");
    await harness.press("<");
    await harness.press("d");
    await harness.waitForText("Drop commit?");
    await harness.press("y");
    await harness.waitForText("dropped");
    repo.write("src/app.ts", "conflicting dirty edit\n");

    await harness.press("z");
    await harness.waitForText("Undo?");
    await harness.press("y");
    await harness.waitForText("⚠ undo done");
    // Both halves are true: the undo landed AND the original edit is safe.
    expect(repo.git("rev-parse HEAD").trim()).toBe(before);
    expect(repo.git("stash list")).toContain("stage undo autostash");
  });

  test("z refuses while an operation is paused", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedMergeConflict(repo);
    harness = await launchApp(repo);
    await harness.waitForText("MERGING");

    await harness.press("z");
    await harness.waitForText("finish the current operation first");
    expect(harness.screen()).not.toContain("Undo?");
  });

  test("Z with nothing undone refuses", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.type("Z");
    await harness.waitForText("nothing to redo");
  });
});

describe("range select", () => {
  test("v anchors in commits; j extends; d drops the span in one rebase", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "b.txt", "b\n", "add b");
    seedCommit(repo, "c.txt", "c\n", "add c");
    seedCommit(repo, "d.txt", "d\n", "add d");
    harness = await launchApp(repo);
    await harness.waitForText("add d");

    await harness.press("4");
    await harness.press("<"); // newest (add d)
    await harness.press("v");
    await harness.waitForText("1 selected");
    await harness.press("j"); // sticky: plain movement extends
    await harness.waitForText("2 selected");
    await harness.press("d");
    await harness.waitForText("Drop commits?");
    await harness.waitForText("2 commits");
    await harness.press("y");
    await harness.waitForText("dropped 2 commits");

    expect(repo.git("log --format=%s").trim().split("\n")).toEqual(["add b", "initial commit"]);
    // The range cleared with the verb.
    expect(harness.screen()).not.toContain("selected");
  });

  test("s on a span squashes it into the commit below with messages combined", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "b.txt", "b\n", "add b");
    seedCommit(repo, "c.txt", "c\n", "add c");
    seedCommit(repo, "d.txt", "d\n", "add d");
    harness = await launchApp(repo);
    await harness.waitForText("add d");

    await harness.press("4");
    await harness.press("<");
    await harness.press("j", { shift: true }); // J starts the range without v
    await harness.waitForText("2 selected");
    await harness.press("s");
    await harness.waitForText("Squash commits?");
    await harness.press("y");
    await harness.waitForText("squashed 2 commits");

    expect(repo.git("log --format=%s").trim().split("\n")).toEqual(["add b", "initial commit"]);
    const message = repo.git("log -1 --format=%B");
    expect(message).toContain("add c");
    expect(message).toContain("add d");
    expect(fs.existsSync(path.join(repo.root, "d.txt"))).toBe(true);
  });

  test("space stages a file span; esc clears the range before the filter", async () => {
    // Substring filter semantics pinned (the test is about RANGE mechanics).
    process.env["STAGE_NO_FFF"] = "1";
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("src/app.ts", "changed a\n");
    repo.write("README.md", "changed b\n");
    repo.write("zz.txt", "new\n");
    harness = await launchApp(repo);
    await harness.waitForText("zz.txt");

    await harness.press("2");
    await harness.press("<"); // rows sort deterministically by path
    // In the FILES panel v is the view cycle (its own binding wins), so the
    // range gesture here is shift+j — by design.
    await harness.press("j", { shift: true });
    await harness.waitForText("2 selected");
    await harness.press(" ");
    await harness.waitForText("staged 2 selected files");
    const staged = repo.git("diff --cached --name-only").trim().split("\n").sort();
    expect(staged).toEqual(["README.md", "src/app.ts"]);

    // esc peel order: an active range goes first, the filter survives it.
    await harness.press("/");
    await harness.type("zz");
    await harness.press("RETURN");
    await harness.press("j", { shift: true });
    await harness.waitForText("1 selected"); // one visible row: J clamps to it
    await harness.press("ESCAPE");
    await harness.waitForGone("1 selected");
    expect(harness.screen()).toContain("zz"); // the filter is still applied
  });

  test("d discards a file span behind one counted confirm", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("src/app.ts", "dirty\n");
    repo.write("README.md", "dirty\n");
    harness = await launchApp(repo);
    await harness.waitForText("README.md");

    await harness.press("2");
    await harness.press("<");
    await harness.press("j", { shift: true }); // files-panel range gesture
    await harness.waitForText("2 selected");
    await harness.press("d");
    await harness.waitForText("Discard selected files?");
    await harness.waitForText("2 files");
    await harness.press("y");
    await harness.waitForText("discarded 2 files");

    expect(repo.git("status --porcelain").trim()).toBe("");
    expect(fs.readFileSync(path.join(repo.root, "README.md"), "utf8")).toBe("# fixture\n");
  });

  test("the anchor follows its ITEM across a refresh that inserts rows above it", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("mm.txt", "m\n");
    repo.write("nn.txt", "n\n");
    harness = await launchApp(repo);
    await harness.waitForText("nn.txt");

    // Anchor a 2-row span on mm+nn (rows sort by path: README, mm, nn, src/…
    // — wait: flat rows sort untracked with the rest by path; select by
    // filter to be exact).
    await harness.press("2");
    await harness.press("/");
    await harness.type("txt");
    await harness.press("RETURN"); // narrowed: mm.txt, nn.txt
    await harness.press("<");
    await harness.press("j", { shift: true }); // files-panel range gesture
    await harness.waitForText("2 selected");

    // A new file that sorts FIRST lands via the fs watcher: with an
    // index-frozen anchor the span would silently swing onto it, and the
    // stage below would grab a file the user never selected.
    // Generous budget: this wait races the fs watcher, which lags under
    // full-suite load (the openLog budget story).
    repo.write("aa.txt", "a\n");
    await harness.waitForText("aa.txt", 200);
    await harness.waitForText("2 selected"); // span survived, same size

    await harness.press(" ");
    await harness.waitForText("staged 2 selected files");
    const staged = repo.git("diff --cached --name-only").trim().split("\n").sort();
    expect(staged).toEqual(["mm.txt", "nn.txt"]); // NOT aa.txt
  });

  test("tree mode: an expanded dir row in the span contributes nothing extra", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("src/app.ts", "one\n");
    repo.write("src/other.ts", "two\n");
    repo.write("src/third.ts", "three\n");
    harness = await launchApp(repo);
    await harness.waitForText("src/app.ts");

    await harness.press("2");
    await harness.press("`"); // tree view: src/ dir row + its three children
    await harness.waitForText("▾  src/");
    await harness.press("<"); // the dir row
    await harness.press("j", { shift: true }); // span = [src/ (expanded), app.ts]
    await harness.waitForText("2 selected");
    await harness.press(" ");
    // Only the highlighted FILE row stages: the expanded dir's other children
    // render as their own (unhighlighted) rows and must not ride along.
    await harness.waitForText("staged 1 selected file");
    expect(repo.git("diff --cached --name-only").trim()).toBe("src/app.ts");
  });

  test("t on a span reverts every commit in it", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "b.txt", "b\n", "add b");
    seedCommit(repo, "c.txt", "c\n", "add c");
    harness = await launchApp(repo);
    await harness.waitForText("add c");

    await harness.press("4");
    await harness.press("<");
    await harness.press("v");
    await harness.press("j");
    await harness.waitForText("2 selected");
    await harness.press("t");
    await harness.waitForText("Revert commits?");
    await harness.press("y");
    await harness.waitForText("reverted 2 commits");

    const log = repo.git("log --format=%s").trim().split("\n");
    expect(log[0]).toContain('Revert "add b"');
    expect(log[1]).toContain('Revert "add c"');
    expect(fs.existsSync(path.join(repo.root, "b.txt"))).toBe(false);
    expect(fs.existsSync(path.join(repo.root, "c.txt"))).toBe(false);
  });

  test("v in the files panel still cycles the view (its own binding wins)", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("src/app.ts", "changed\n");
    harness = await launchApp(repo);
    await harness.waitForText("src/app.ts");

    await harness.press("2");
    await harness.press("v");
    // The 3-state view cycle fired — no range anchor appeared.
    await harness.waitForText("src/app.ts (file)");
    expect(harness.screen()).not.toContain("selected");
  });

  test("d deletes a branch span, force-flagging the unmerged ones", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("branch doomed-merged");
    repo.git("checkout -qb doomed-ahead");
    seedCommit(repo, "extra.txt", "x\n", "unmerged work");
    repo.git("checkout -q main");
    harness = await launchApp(repo);
    await harness.waitForText("doomed-merged");

    await harness.press("3");
    // Narrow to the doomed pair: the range covers the WHOLE narrowed list,
    // so same-second branch-order ties can't change what gets deleted.
    await harness.press("/");
    await harness.type("doomed");
    await harness.press("RETURN");
    await harness.press("<");
    await harness.press("v");
    await harness.press("j");
    await harness.waitForText("2 selected");
    await harness.press("d");
    await harness.waitForText("Delete branches?");
    await harness.waitForText("doomed-ahead"); // named as the unmerged one
    await harness.press("y");
    await harness.waitForText("deleted 2 branches");

    expect(repo.git("branch --format='%(refname:short)'").trim()).toBe("main");
  });

  test("d drops a stash span in descending order", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("src/app.ts", "one\n");
    repo.git("stash push -q -m first");
    repo.write("src/app.ts", "two\n");
    repo.git("stash push -q -m second");
    harness = await launchApp(repo);
    await harness.waitForText("second");

    await harness.press("5");
    await harness.press("<");
    await harness.press("v");
    await harness.press("j");
    await harness.waitForText("2 selected");
    await harness.press("d");
    await harness.waitForText("Drop stashes?");
    await harness.press("y");
    await harness.waitForText("dropped 2 stashes");

    expect(repo.git("stash list").trim()).toBe("");
  });

  test("t reverts (lazygit's key); v no longer does", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "b.txt", "b\n", "add b");
    harness = await launchApp(repo);
    await harness.waitForText("add b");

    await harness.press("4");
    await harness.press("v"); // range toggle now
    await harness.waitForText("1 selected");
    expect(harness.screen()).not.toContain("Revert commit?");
    await harness.press("ESCAPE");
    // Await esc's observable before the next key (the recorded esc-window
    // alt-chord hazard), or esc+t can merge and both vanish.
    await harness.waitForGone("1 selected");
    await harness.press("t");
    await harness.waitForText("Revert commit?");
    await harness.press("y");
    await harness.waitForText("reverted");
    expect(repo.git("log -1 --format=%s")).toContain("Revert");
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

describe("cherry-pick from the branch log", () => {
  // Navigate the branches panel until `branch`'s log previews, then enter it.
  // Each candidate row gets a short waitForText window before moving on —
  // previews build async, so a bare screen poll would overshoot the row.
  const openLog = async (branch: string) => {
    const app = harness!;
    const title = `${branch} — recent commits`;
    await app.press("3");
    await app.press("<");
    // 20 attempts (~600ms) per row: a tighter budget times out under heavy
    // machine load and the catch would then advance PAST the target branch.
    for (let presses = 0; presses < 3; presses += 1) {
      try {
        await app.waitForText(title, 20);
        break;
      } catch {
        await app.press("j");
      }
    }
    await app.waitForText(title);
    await app.press("RETURN");
    await app.waitForText("cherry-pick"); // log footer hint
  };

  test("space in the log view applies the commit onto the current branch", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("checkout -qb picksource");
    seedCommit(repo, "picked.txt", "cherry\n", "pickable commit");
    repo.git("checkout -q main");
    harness = await launchApp(repo);
    await harness.waitForText("picksource");

    // openLog WAITS for each row's async preview before advancing. The old
    // inline nav here used a zero-wait sync screen check: when picksource
    // sorted first (its commit crossed a second boundary, so -committerdate
    // put it above main) AND its preview hadn't painted yet, the check pressed
    // j onto main and then waited forever for picksource's preview — the
    // ~1-in-6 under-load flake.
    await openLog("picksource");
    await harness.press(" ");
    await harness.waitForText("Cherry-pick commit?");
    await harness.press("y");
    await harness.waitForText("cherry-picked");
    expect(repo.git("log -1 --format=%s")).toContain("pickable commit");
    expect(fs.existsSync(path.join(repo.root, "picked.txt"))).toBe(true);
  });

  test("the cursor resets to the top when entering another branch's log", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    // Branch "deep" gets extra commits so its log has rows below the top;
    // branch "top-target" gets one distinct commit that sits at row 0.
    repo.git("checkout -qb deep");
    for (const n of [1, 2]) {
      seedCommit(repo, `deep-${n}.txt`, `${n}\n`, `deep commit ${n}`);
    }
    repo.git("checkout -q main");
    repo.git("checkout -qb top-target");
    seedCommit(repo, "top.txt", "top\n", "top target commit");
    repo.git("checkout -q main");
    harness = await launchApp(repo);
    await harness.waitForText("top-target");

    // Walk the cursor down inside deep's log, leave, then enter the other log:
    // a stale cursor would cherry-pick the wrong row there.
    await openLog("deep");
    await harness.press("j");
    await harness.press("j");
    await harness.press("ESCAPE");
    // A lone ESC is parse-ambiguous: the next key sent too soon merges into an
    // alt+ combo and both drop. Wait for the log footer to clear first.
    await harness.waitForGone("cherry-pick");
    await openLog("top-target");
    await harness.press(" ");
    await harness.waitForText("Cherry-pick commit?");
    await harness.press("y");
    await harness.waitForText("cherry-picked");
    expect(repo.git("log -1 --format=%s")).toContain("top target commit");
  });

  test("the cursor follows its commit when a refresh prepends rows to the same log", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("checkout -qb picksource");
    seedCommit(repo, "one.txt", "1\n", "pickable one");
    seedCommit(repo, "two.txt", "2\n", "pickable two");
    repo.git("checkout -q main");
    harness = await launchApp(repo);
    await harness.waitForText("picksource");

    await openLog("picksource");
    await harness.press("j"); // row 1 = "pickable one" (row 0 is "pickable two")
    // Advance picksource behind the app's back (commit-tree needs no checkout),
    // then refresh: the log gains a row at the top. The cursor must stay on
    // "pickable one" — a raw row index would now target "pickable two".
    const grown = repo
      .git('commit-tree "picksource^{tree}" -p picksource -m "pickable three"')
      .trim();
    repo.git(`update-ref refs/heads/picksource ${grown}`);
    await harness.type("R"); // refresh (uppercase, lazygit parity)
    await harness.waitForText("pickable three");
    await harness.press(" ");
    await harness.waitForText("Cherry-pick commit?");
    await harness.press("y");
    await harness.waitForText("cherry-picked");
    expect(repo.git("log -1 --format=%s")).toContain("pickable one");
  });
});

describe("commit graph", () => {
  /** A merged branch: base → (side work) + (main work) → merge. */
  const seedMergedRepo = (repo: ReturnType<typeof createFixtureRepo>) => {
    seedCommit(repo, "f.txt", "base\n", "base commit");
    repo.git("checkout -q -b side");
    seedCommit(repo, "side.txt", "s\n", "side work");
    repo.git("checkout -q main");
    seedCommit(repo, "main.txt", "m\n", "main work");
    repo.git('merge -q --no-ff -m "merge side" side');
  };

  test("a merge draws the fork glyph and a second lane", async () => {
    const repo = createFixtureRepo();
    seedMergedRepo(repo);
    harness = await launchApp(repo);
    const frame = await harness.waitForText("merge side");

    // The merge row forks (◎─╮); the straddled rows carry the second lane.
    expect(frame).toContain("◎─╮");
    expect(frame).toContain("│");
    expect(frame).toContain("○");
  });

  test("a live filter hides the graph; clearing it brings the lanes back", async () => {
    const repo = createFixtureRepo();
    seedMergedRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("merge side");

    await harness.press("4");
    await harness.press("/");
    await harness.type("side");
    // The narrowed list would draw edges between non-adjacent commits — the
    // graph must vanish entirely, not redraw over the filtered rows.
    await harness.waitForGone("◎");
    expect(harness.screen()).not.toContain("○");

    await harness.press("ESCAPE"); // leave the filter input (query kept)
    await harness.press("ESCAPE"); // clear the filter
    await harness.waitForText("◎─╮");
  });

  test("commitGraph: false renders the plain hash+subject rows", async () => {
    const repo = createFixtureRepo();
    seedMergedRepo(repo);
    harness = await launchApp(repo, { commitGraph: false });
    const frame = await harness.waitForText("merge side");
    expect(frame).not.toContain("◎");
    expect(frame).not.toContain("○");
  });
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

describe("author editing (a on commits)", () => {
  test("set author on an older commit through menu and input", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "two.txt", "2\n", "second commit");
    harness = await launchApp(repo);
    await harness.waitForText("second commit");

    await harness.press("4");
    await harness.press("j"); // the older commit ("initial commit")
    await harness.press("a");
    await harness.waitForText("Amend attribute");
    await harness.press("j"); // set author
    await harness.press("RETURN");
    await harness.waitForText("Set author on");
    await harness.type("Ada Lovelace <ada@example.com>");
    await harness.press("RETURN");
    await harness.waitForText("set author on");
    expect(repo.git('log -1 --format="%an <%ae>" HEAD~1').trim()).toBe(
      "Ada Lovelace <ada@example.com>",
    );
    expect(repo.git("log --format=%s").trim().split("\n")).toEqual([
      "second commit",
      "initial commit",
    ]);
  });

  test("range reset-author rewrites the whole span", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git('commit -q --allow-empty -m second --author="Them <them@example.com>"');
    repo.git('commit -q --allow-empty -m third --author="Them <them@example.com>"');
    harness = await launchApp(repo);
    await harness.waitForText("third");

    await harness.press("4");
    await harness.press("v");
    await harness.press("j"); // span: third + second
    await harness.waitForText("2 selected");
    await harness.press("a");
    await harness.waitForText("Amend attribute — 2 commits");
    await harness.press("RETURN"); // reset author
    await harness.waitForText("reset author on 2 commits");
    expect(repo.git("log -1 --format=%an HEAD").trim()).toBe("Test");
    expect(repo.git("log -1 --format=%an HEAD~1").trim()).toBe("Test");
  });

  test("a non-HEAD merge commit refuses", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("checkout -qb side");
    seedCommit(repo, "s.txt", "s\n", "side work");
    repo.git("checkout -q main");
    seedCommit(repo, "m.txt", "m\n", "main work");
    repo.git('merge -q --no-ff -m "merge side" side');
    seedCommit(repo, "top.txt", "t\n", "on top");
    harness = await launchApp(repo);
    await harness.waitForText("on top");

    await harness.press("4");
    await harness.press("j"); // the merge commit (non-HEAD)
    await harness.waitForText("— merge side"); // its details pane title
    await harness.press("a");
    await harness.waitForText("is a merge — cannot rewrite");
  });
});

describe("explorer ignored files (stage 1 of the explorer/watcher arc)", () => {
  const seedIgnoredRepo = (repo: ReturnType<typeof createFixtureRepo>) => {
    seedBasicRepo(repo);
    repo.write(".gitignore", "dist/\n.env\n");
    repo.git("add .gitignore");
    repo.git('commit -qm "ignore rules"');
    repo.write("dist/inner.txt", "generated inner content\n");
    // A nested single-subdir chain — the shape whose compression across the
    // lazy boundary was the review HIGH (unbrowsable when merged).
    repo.write("dist/chunks/deep.txt", "deep chunk\n");
    repo.write(".env", "SECRET=1\n");
  };

  test("greyed lazy entries: collapsed dir, expand on enter, file view works", async () => {
    const repo = createFixtureRepo();
    seedIgnoredRepo(repo);
    harness = await launchApp(repo);
    // The git views stay clean: ignored files appear NOWHERE before the
    // explorer opens (status is clean, files panel empty).
    const before = await harness.waitForText("working tree clean");
    expect(before).not.toContain(".env");
    expect(before).not.toContain("dist");

    await harness.press("6");
    const explorer = await harness.waitForText(".env"); // the ignored layer
    expect(explorer).toContain("dist/");
    expect(explorer).not.toContain("inner.txt"); // lazy: contents unread

    // The collapsed ignored dir's contents stay invisible to the filter
    // (the laziness contract; fff's walker honors .gitignore too). The
    // fff-served filter may return weak FUZZY near-misses (.gitignore
    // fuzzy-matches "inner"), so assert on the absence of the real target,
    // not on the "no matches" placeholder.
    await harness.press("/");
    await harness.type("inner");
    await harness.press("RETURN"); // commit so the frame settles
    await Bun.sleep(50);
    expect(harness.screen()).not.toContain("inner.txt");
    await harness.press("ESCAPE");
    await harness.press("ESCAPE");
    await harness.waitForGone("/inner"); // filter chip gone, tree is back

    // Expand the ignored dir (row 0: dirs sort first) — one level reads in:
    // the nested dir arrives as its OWN collapsed row (never compressed into
    // its parent across the lazy boundary), files beside it.
    await harness.press("<");
    await harness.press("RETURN");
    await harness.waitForText("inner.txt");
    expect(harness.screen()).toContain("chunks/");
    expect(harness.screen()).not.toContain("deep.txt"); // still lazy
    await harness.press("j"); // onto the nested chunks/ row
    await harness.press("RETURN");
    await harness.waitForText("deep.txt"); // second level reads on ITS expand
    await harness.press("k");
    await harness.press("k");
    await harness.press("RETURN"); // collapse dist again
    await harness.waitForGone("inner.txt");
    await harness.press("RETURN"); // re-expand
    await harness.waitForText("inner.txt");
    // chunks kept its OWN expansion across the parent's collapse cycle, so
    // the rows are dist ▾ / chunks ▾ / deep.txt / inner.txt.
    await harness.waitForText("deep.txt");
    await harness.press("j");
    await harness.press("j");
    await harness.press("j"); // chunks → deep.txt → inner.txt
    await harness.waitForText("generated inner content"); // file view renders

    // …and now the filter finds the LOADED row.
    await harness.press("/");
    await harness.type("inner");
    await harness.waitForText("inner.txt");
    await harness.press("ESCAPE");
    await harness.press("ESCAPE");
  });

  test("an external write inside an EXPANDED ignored dir appears with no keypress", async () => {
    // Stage 2's ignored channel end to end: watcher classifies the write as
    // ignored, the App's gate sees the dir expanded, and only the explorer
    // layer re-lists (never the full refresh batch).
    const repo = createFixtureRepo();
    seedIgnoredRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("ignore rules"); // git views loaded

    await harness.press("6");
    await harness.waitForText(".env"); // explorer's ignored layer in
    await harness.press("<");
    await harness.press("RETURN"); // expand dist/
    await harness.waitForText("inner.txt");

    repo.write("dist/fresh.txt", "fresh\n");
    await harness.waitForText("fresh.txt", 200); // watcher-driven, debounced
  });

  test("the settings row hides the ignored layer live", async () => {
    const repo = createFixtureRepo();
    seedIgnoredRepo(repo);
    harness = await launchApp(repo, { width: 170 });
    await harness.press("6");
    await harness.waitForText(".env");

    await harness.press(",");
    await harness.waitForText("Settings");
    await harness.press("TAB");
    await harness.waitForText("Ignored files");
    for (let i = 0; i < 10; i += 1) {
      await harness.press("j"); // down to the Ignored files row
    }
    await harness.press("l"); // on → off
    await harness.press("ESCAPE");
    await harness.waitForGone("Settings");
    await harness.waitForGone(".env");
    // The ROW form ("▸  dist/") — the main-pane title may briefly hold the
    // previously selected dir's name while content re-derives.
    expect(harness.screen()).not.toContain("▸  dist/");
  });
});

describe("explorer row windowing (scale pass stage 2)", () => {
  // 300 root files: far past the mounted window (viewport + 2×40 overscan at
  // the harness's ~30-row viewport), so end-jump, click-through-spacer, and
  // filter all cross window boundaries. Numbered content ties each row to a
  // main-pane render the frame can assert on.
  const seedBulkRepo = (repo: ReturnType<typeof createFixtureRepo>) => {
    seedBasicRepo(repo);
    for (let index = 0; index < 300; index += 1) {
      const id = String(index).padStart(3, "0");
      repo.write(`f${id}.txt`, `bulk content ${id}\n`);
    }
    repo.git("add -A");
    repo.git('commit -qm "bulk files"');
  };

  test("end-jump paints in the same render; clicks land through the spacer", async () => {
    const repo = createFixtureRepo();
    seedBulkRepo(repo);
    harness = await launchApp(repo);
    await harness.press("6");
    await harness.waitForText("f000.txt");

    // `>` = list.last: the cursor slice mounts the tail while the viewport
    // mirror still points at the top — the destination must be visible.
    // (Locale sort puts README.md last, after the f-block; step up onto it.)
    await harness.press(">");
    await harness.waitForText("f299.txt");
    await harness.press("k");
    await harness.waitForText("bulk content 299"); // main pane follows
    expect(harness.screen()).not.toContain("f000.txt");

    // Mouse geometry through a ~250-row top spacer: rows must sit at the
    // exact y the scrollbox scrolled to, or this clicks the wrong item.
    await harness.clickText("f290.txt");
    await harness.waitForText("bulk content 290");

    // Back to the top: the tail unmounts, the head remounts. Row 0 is the
    // src/ dir (dirs sort first); one j lands on f000.
    await harness.press("<");
    await harness.waitForText("f000.txt");
    await harness.press("j");
    await harness.waitForText("bulk content 000");
    expect(harness.screen()).not.toContain("f299.txt");
  });

  test("wheel scroll moves the window; filter narrows to a fully-mounted list", async () => {
    // Engine off: this test pins WINDOWING geometry against the substring
    // filter's exact row set — fuzzy hits (f029 matches "f29") would blur it.
    process.env["STAGE_NO_FFF"] = "1";
    const repo = createFixtureRepo();
    seedBulkRepo(repo);
    harness = await launchApp(repo);
    await harness.press("6");
    await harness.waitForText("f000.txt");

    // Wheel over the list: scrollTop moves without the selection, the
    // viewport mirror follows (16ms coalesce), and the window slides —
    // waitForText's render polling absorbs the deferral.
    const cell = harness.locateText("f000.txt");
    for (let step = 0; step < 20; step += 1) {
      await harness.scroll(cell.x, cell.y, "down");
    }
    await harness.waitForGone("f000.txt");

    // Filter with a DEEP cursor (the review-caught shrink case): selection
    // parked at the bottom, then the list narrows 300→10 under it. The
    // clamped cursor slice must mount the short list — unclamped, both
    // windows collapse empty and the panel would strand as one dead spacer.
    await harness.press(">");
    await harness.waitForText("f299.txt");
    await harness.press("/");
    await harness.type("f29");
    await harness.waitForText("f290.txt");
    await harness.waitForText("f299.txt"); // all ten fit — no windowing left
    await harness.press("ESCAPE");
    await harness.press("ESCAPE");
    // Clearing restores the selection by identity — deep in the tail again.
    await harness.waitForText("f299.txt");
    expect(harness.screen()).not.toContain("f000.txt");
  });
});

describe("fff-served explorer filter (UX redesign stage A)", () => {
  afterEach(() => {
    delete process.env["STAGE_NO_FFF"];
  });

  test("/ in the explorer is whole-repo and typo-tolerant; selection previews", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("src/deep/watcher.ts", "const watcherContentMarker = 1;\n");
    repo.git("add -A");
    repo.git('commit -qm "add watcher"');
    harness = await launchApp(repo);
    await harness.waitForText("add watcher");

    await harness.press("6");
    await harness.waitForText("README.md");
    // The nested file lives under a COLLAPSED subtree — the old substring
    // filter could not see it; fff searches the whole index.
    expect(harness.screen()).not.toContain("watcher.ts");
    await harness.press("/");
    await harness.type("wathcer"); // typo — fff's whole point
    await harness.waitForText("src/deep/watcher.ts"); // flat row, full path
    // enter commits the filter; the main pane preview rebuilds on commit
    // (live-typing previews are deliberately gated — a git spawn per
    // keystroke is jank; pre-existing filter contract).
    await harness.press("RETURN");
    await harness.waitForText("src/deep/watcher.ts");
    await harness.waitForText("watcherContentMarker");
    // esc clears back to the tree.
    await harness.press("ESCAPE");
    await harness.waitForGone("src/deep/watcher.ts");
    await harness.waitForText("README.md");
  });

  test("an fff hit keeps its status decoration; force-added-in-ignored survives", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    // Force-added tracked file inside a gitignored dir: invisible to fff's
    // walker (skips ignored dirs, no index-awareness) — the substring floor
    // must keep it in the filter (review-caught MED).
    repo.write(".gitignore", "build/\n");
    repo.write("build/keeper.txt", "kept artifact\n");
    repo.git("add -f build/keeper.txt");
    repo.git("add .gitignore");
    repo.git('commit -qm "keeper"');
    repo.write("src/app.ts", "const changed = 1;\n"); // unstaged modify
    harness = await launchApp(repo);
    await harness.waitForText("1 changed");

    await harness.press("6");
    await harness.waitForText("README.md");
    await harness.press("/");
    await harness.type("app");
    await harness.waitForText("src/app.ts");
    // The modified badge rides the entry into the filtered flat row
    // (".M path" — match the ROW, not the main-pane title that also
    // carries the path).
    expect(harness.screen()).toMatch(/\.M\s+src\/app\.ts/);
    await harness.press("ESCAPE");
    await harness.press("ESCAPE");
    // The kept-filter trap (recorded hazard): wait for the TREE to restore
    // before the next query, or it appends to the kept one.
    await harness.waitForText("▸  src/");
    await harness.press("/");
    await harness.type("keeper");
    await harness.waitForText("build/keeper.txt"); // the substring floor
  });

  test("degrade (STAGE_NO_FFF): filter falls back to substring over loaded rows", async () => {
    process.env["STAGE_NO_FFF"] = "1";
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("6");
    await harness.waitForText("README.md");
    await harness.press("/");
    // Substring over the flat listing still works (collapsed tracked files
    // included — that was always true)…
    await harness.type("app");
    await harness.waitForText("src/app.ts");
    // …but TYPO tolerance is what degrades: no fuzzy without the engine.
    await harness.type("q"); // "appq"
    await harness.waitForText("no matches");
    await harness.press("ESCAPE");
    await harness.press("ESCAPE");
    await harness.waitForText("README.md");
  });
});

describe("fff-served files filter (UX redesign stage B)", () => {
  test("typo-tolerant over changed files; DELETED files survive via the floor", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("src/deep/watcher.ts", "w\n");
    repo.git("add -A");
    repo.git('commit -qm "watcher"');
    repo.write("src/deep/watcher.ts", "changed\n"); // modified → in the panel
    repo.git("rm -q README.md"); // deleted → in the panel, NOT on disk
    harness = await launchApp(repo);
    await harness.waitForText("1 changed");

    await harness.press("2");
    await harness.press("/");
    await harness.type("wathcer"); // typo — fff ranks it in
    await harness.waitForText("src/deep/watcher.ts");
    await harness.press("ESCAPE");
    await harness.press("ESCAPE");
    await harness.waitForGone("/wathcer"); // the CHIP is gone, not just rows
    await harness.press("/");
    // fff cannot see a deleted file (it is not on disk) — the substring
    // floor over the PANEL's porcelain entries keeps it findable.
    await harness.type("READmalformed".slice(0, 4)); // "READ"
    await harness.waitForText("README.md");
    // The row keeps its git-semantic decoration (staged delete = "D.").
    expect(harness.screen()).toMatch(/D\.\s+README\.md/);
  });

  test("a rename's two halves are both findable (A by fuzzy, D by the floor)", async () => {
    // status runs --no-renames: a git mv is an A entry (new path, on disk —
    // fff sees it) plus a D entry (gone from disk — only the floor can).
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("mv README.md MANUAL.md");
    harness = await launchApp(repo);
    await harness.waitForText("staged");

    await harness.press("2");
    await harness.press("/");
    await harness.type("MAUNAL"); // typo'd NEW name — fff fuzzy
    await harness.waitForText("MANUAL.md");
    await harness.press("ESCAPE");
    await harness.press("ESCAPE");
    await harness.waitForGone("/MAUNAL");
    await harness.press("/");
    await harness.type("README"); // OLD name: deleted, substring floor
    await harness.waitForText("README.md");
  });
});

describe("search panel (UX redesign stage C)", () => {
  afterEach(() => {
    delete process.env["STAGE_NO_FFF"];
  });

  test("F greps; hits preview AT the line; results persist across panels", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    // The needle sits DEEP in a long file: the preview must scroll to it —
    // top-of-file would not show the marker or its neighbor lines.
    const deep = Array.from({ length: 80 }, (_, i) => `filler line ${i}`);
    deep[60] = "the grepNeedle sits here";
    deep[61] = "neighborBelowMarker";
    repo.write("docs/long.md", deep.join("\n") + "\n");
    repo.git("add -A");
    repo.git('commit -qm "long doc"');
    harness = await launchApp(repo);
    await harness.waitForText("long doc");

    await harness.press("F", { shift: true });
    await harness.waitForText("Search");
    await harness.type("grepNeedle");
    await harness.press("RETURN"); // commit the query (the filter idiom)
    await harness.waitForText("docs/long.md:61");
    // Preview at the line: the match AND its next line are on screen — the
    // view scrolled to ~line 61 of an 80-line file.
    await harness.waitForText("the grepNeedle sits here");
    await harness.waitForText("neighborBelowMarker");
    expect(harness.screen()).not.toContain("filler line 0"); // not at top

    // Results persist: jump to a git panel; F is the way back (no jump
    // digit — Niko's call) and re-entry keeps hits NAVIGABLE (no input).
    await harness.press("1");
    await harness.waitForGone("docs/long.md:61");
    await harness.press("F", { shift: true });
    await harness.waitForText("docs/long.md:61"); // same hits, no retype
    await harness.waitForText("enter focus diff"); // list footer = navigable
  });

  test("j/k re-previews each hit's line; enter focuses main; esc returns", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write(
      "a.txt",
      Array.from({ length: 40 }, (_, i) => (i === 30 ? "twinNeedle aAnchor" : `a pad ${i}`)).join(
        "\n",
      ) + "\n",
    );
    repo.write(
      "b.txt",
      Array.from({ length: 40 }, (_, i) => (i === 5 ? "twinNeedle bAnchor" : `b pad ${i}`)).join(
        "\n",
      ) + "\n",
    );
    repo.git("add -A");
    repo.git('commit -qm "twins"');
    harness = await launchApp(repo);
    await harness.waitForText("twins");

    await harness.press("F", { shift: true });
    await harness.waitForText("Search");
    await harness.type("twinNeedle");
    await harness.press("RETURN");
    await harness.waitForText("a.txt:31");
    await harness.waitForText("b.txt:6");
    // Hit 1 previews a.txt at line 31 (deep — top not visible).
    await harness.waitForText("aAnchor");
    expect(harness.screen()).not.toContain("a pad 0");
    // j → the OTHER file's hit previews at ITS line.
    await harness.press("j");
    await harness.waitForText("bAnchor");
    await harness.waitForText("b pad 0"); // line 6 of 40: top IS visible
    // enter focuses the main pane; esc returns to the search panel with the
    // sidebar preserved (contentSource keeps the group).
    await harness.press("RETURN");
    await harness.waitForText("j/k scroll"); // main-focused footer
    await harness.press("ESCAPE");
    await harness.waitForText("enter focus diff"); // back on the hit list
    await harness.waitForText("b.txt:6");
  });

  test("zero hits honest; degrade names the engine; esc backs out", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("F", { shift: true });
    await harness.waitForText("Search");
    await harness.type("nothinghere");
    await harness.press("RETURN");
    await harness.waitForText("no matches");
    await harness.waitForText("enter focus diff"); // list footer = input closed
    await harness.press("ESCAPE"); // clears the query
    await harness.waitForGone("/nothinghere");
    await harness.press("1");
    await harness.waitForText("working tree clean"); // back among git panels

    process.env["STAGE_NO_FFF"] = "1";
    await harness.press("F", { shift: true });
    await harness.waitForText("Search");
    await harness.type("anything");
    await harness.press("RETURN");
    await harness.waitForText("grep needs fff");
  });
});
