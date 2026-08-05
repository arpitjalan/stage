/**
 * TUI flow tests: branches, tags, remotes, and the fast-forward/stash-menu/yank paper cuts.
 * Split from flows.test.tsx (same harness contract: real keys in, real
 * frames + git out); the shared afterEach boilerplate repeats per file.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { configPath, flushConfigWrites } from "../src/core/config";
import {
  claimTempConfigHome,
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

afterEach(async () => {
  await harness?.dispose();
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

  test("c checks out a branch matched by a fuzzy subsequence needle", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("branch feature/foo-bar");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.press("c");
    await harness.waitForText("Checkout");
    // "ffb" is a subsequence (f‥f‥b) but NOT a substring of feature/foo-bar —
    // only the fuzzy tier surfaces it, the whole reason for typeahead.
    await harness.type("ffb");
    await harness.waitForText("feature/foo-bar");
    await harness.press("RETURN");
    await harness.waitForText("checked out feature/foo-bar");
    expect(repo.git("branch --show-current").trim()).toBe("feature/foo-bar");
  });

  test("c with a sha (no corpus hit) submits the literal text — a detached checkout", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "later.txt", "l\n", "later work");
    const first = repo.git("rev-parse HEAD~1").trim();
    harness = await launchApp(repo);
    await harness.waitForText("later work");

    await harness.press("3");
    await harness.press("c");
    await harness.waitForText("Checkout");
    await harness.type(first); // a sha is in no corpus → the no-hit literal path
    await harness.waitForText("no matches");
    await harness.press("RETURN");
    // git's DWIM detaches HEAD at the sha; the synthetic detached row appears.
    await harness.waitForText("HEAD detached");
    expect(repo.git("rev-parse HEAD").trim()).toBe(first);
    expect(repo.git("branch --show-current").trim()).toBe("");
  });

  test("c then esc closes the typeahead with no checkout", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("branch other");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.press("c");
    await harness.waitForText("Checkout");
    await harness.press("ESCAPE");
    await harness.waitForGone("Checkout"); // await esc's effect before asserting
    expect(repo.git("branch --show-current").trim()).toBe("main");
  });

  test("c tab-completes the highlighted hit into the input before submit", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("branch feature/foo-bar");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.press("c");
    await harness.waitForText("Checkout");
    await harness.type("ffb");
    await harness.waitForText("feature/foo-bar");
    expect(harness.screen()).toContain("ffb"); // the typed needle is in the input
    await harness.press("TAB");
    await harness.waitForGone("ffb"); // tab replaced the needle with the full name
    expect(harness.screen()).toContain("feature/foo-bar");
    await harness.press("RETURN");
    await harness.waitForText("checked out feature/foo-bar");
    expect(repo.git("branch --show-current").trim()).toBe("feature/foo-bar");
  });

  test("c with empty input is inert on Enter — no accidental checkout of the top hit", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    // `other` gets a NEWER commit so it sorts ABOVE main in the recency-ordered
    // corpus: filterTypeahead returns the whole corpus for an empty query, so a
    // bare Enter that submitted hits[0] would check out `other`, not stay put.
    repo.git("checkout -qb other");
    seedCommit(repo, "o.txt", "o\n", "other work");
    repo.git("checkout -q main");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.press("c");
    await harness.waitForText("Checkout");
    await harness.press("RETURN"); // empty input — must do nothing
    // The modal stays open (submit was inert) and no checkout ran.
    expect(harness.screen()).toContain("Checkout");
    expect(repo.git("branch --show-current").trim()).toBe("main");
  });

  test("c: down-arrow moves the highlight and Enter submits the HIGHLIGHTED hit", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("branch release");
    repo.git("branch prerelease");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.press("c");
    await harness.waitForText("Checkout");
    // "release" is a PREFIX hit for the needle, "prerelease" only a SUBSTRING —
    // the tiers fix the order [release, prerelease] regardless of corpus recency
    // (both branches share a commit date, so recency alone is nondeterministic).
    await harness.type("release");
    await harness.waitForText("prerelease");
    // Down moves the highlight off index 0; Enter must submit the highlighted
    // second hit, not the top one — the whole point of fzf-style navigation.
    await harness.press("ARROW_DOWN");
    await harness.press("RETURN");
    await harness.waitForText("checked out prerelease");
    expect(repo.git("branch --show-current").trim()).toBe("prerelease");
  });

  test("c re-typing after moving the highlight resets it to the top hit", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("branch release");
    repo.git("branch prerelease");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.press("c");
    await harness.waitForText("Checkout");
    await harness.type("release"); // hits [release, prerelease], highlight 0
    await harness.waitForText("prerelease");
    await harness.press("ARROW_DOWN"); // highlight → prerelease
    expect(harness.screen()).toContain("▌ prerelease");
    // Editing the value re-filters AND resets the highlight to 0: the top hit is
    // release again. Without the reset, the stale index would submit prerelease.
    await harness.press("BACKSPACE"); // "releas" — still [release, prerelease]
    await harness.waitForText("▌ release");
    await harness.press("RETURN");
    await harness.waitForText("checked out release");
    expect(repo.git("branch --show-current").trim()).toBe("release");
  });

  test("c checks out a remote-qualified name from the corpus (detached HEAD)", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedBareRemote(repo, "origin");
    repo.git("push -q origin main:incoming");
    repo.git("fetch -q origin");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.press("c");
    await harness.waitForText("Checkout");
    // "origin/incoming" is a corpus entry built from the remote's tracking
    // branches — typing it surfaces the hit, and the qualified ref detaches.
    await harness.type("origin/inc");
    await harness.waitForText("origin/incoming");
    await harness.press("RETURN");
    await harness.waitForText("checked out origin/incoming");
    expect(repo.git("branch --show-current").trim()).toBe(""); // detached
    expect(repo.git("rev-parse HEAD").trim()).toBe(repo.git("rev-parse origin/incoming").trim());
  });

  // The SELECTED branch, not the checked-out one — the cursor moves to `side`
  // while main stays checked out, and only side may end up tracking.
  test("u sets an upstream on the selected branch through the typeahead", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedBareRemote(repo, "origin");
    repo.git("branch side");
    repo.git("push -q origin main:incoming");
    repo.git("fetch -q origin");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.press("j"); // → side
    await harness.press("u");
    await harness.waitForText("Upstream of side");
    expect(harness.screen()).toContain("currently untracked");
    // Nothing to unset, so the menu must not offer it.
    expect(harness.screen()).not.toContain("unset upstream");

    await harness.press("RETURN");
    await harness.waitForText("Set upstream of side");
    await harness.type("origin/inc");
    await harness.waitForText("origin/incoming");
    await harness.press("RETURN");
    await harness.waitForText("side tracks origin/incoming");

    expect(repo.git("rev-parse --abbrev-ref side@{u}").trim()).toBe("origin/incoming");
    expect(repo.git("branch --show-current").trim()).toBe("main");
    expect(() => repo.git("rev-parse --abbrev-ref main@{u}")).toThrow();
  });

  test("u refuses to make a branch its own upstream", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedBareRemote(repo, "origin");
    repo.git("branch side");
    repo.git("push -q -u origin main");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.press("j"); // → side
    await harness.press("u");
    await harness.waitForText("Upstream of side");
    await harness.press("RETURN");
    await harness.waitForText("Set upstream of side");
    // "side" fuzzy-matches no remote row, so Enter submits the literal text —
    // which is the only way the self case is reachable at all.
    await harness.type("side");
    await harness.press("RETURN");
    await harness.waitForText("a branch can't track itself");

    // git would have exited 0 here and kept the old upstream, so a success
    // notice would have claimed a change that never happened.
    expect(() => repo.git("rev-parse --abbrev-ref side@{u}")).toThrow();
  });

  test("u names a gone upstream as gone, and can still unset it", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedBareRemote(repo, "origin");
    repo.git("push -q origin main:incoming");
    repo.git("fetch -q origin");
    repo.git("branch --set-upstream-to=origin/incoming main");
    repo.git("push -q origin --delete incoming");
    repo.git("fetch -q --prune origin");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.press("u");
    await harness.waitForText("Upstream of main");
    // Front-loaded: the description is truncated to the menu width, and a long
    // upstream name would push a trailing marker off the end.
    expect(harness.screen()).toContain("gone — origin/incoming");

    await harness.press("j"); // → unset upstream
    await harness.press("RETURN");
    await harness.waitForText("main tracks nothing");
    expect(() => repo.git("rev-parse --abbrev-ref main@{u}")).toThrow();
  });

  test("u unsets an existing upstream", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedBareRemote(repo, "origin");
    repo.git("push -q -u origin main");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.press("u");
    await harness.waitForText("Upstream of main");
    expect(harness.screen()).toContain("currently origin/main");
    expect(harness.screen()).not.toContain("gone"); // a healthy upstream is unmarked

    await harness.press("j"); // → unset upstream
    await harness.press("RETURN");
    await harness.waitForText("main tracks nothing");

    expect(() => repo.git("rev-parse --abbrev-ref main@{u}")).toThrow();
    expect(repo.git("branch --show-current").trim()).toBe("main");
  });

  test("c checks out a tag name from the corpus (detached HEAD)", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "later.txt", "l\n", "later work");
    const first = repo.git("rev-parse HEAD~1").trim();
    seedTag(repo, "v1.0", undefined, first); // tag the FIRST commit
    harness = await launchApp(repo);
    await harness.waitForText("later work");

    await harness.press("3");
    await harness.press("c");
    await harness.waitForText("Checkout");
    // A tag is a corpus entry, not a local branch — git DWIMs it to a detach.
    await harness.type("v1.0");
    await harness.waitForText("v1.0");
    await harness.press("RETURN");
    await harness.waitForText("checked out v1.0");
    expect(repo.git("rev-parse HEAD").trim()).toBe(first); // moved to the tag's commit
    expect(repo.git("branch --show-current").trim()).toBe(""); // detached
  });

  test("c typing a worktree-held branch offers the switch, not a raw git error", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("branch held");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stage-cwt-"));
    const disposeRepo = repo.dispose;
    repo.dispose = () => {
      fs.rmSync(dir, { recursive: true, force: true });
      disposeRepo();
    };
    repo.git(`worktree add -q ${JSON.stringify(path.join(dir, "wt"))} held`);
    harness = await launchApp(repo);
    await harness.waitForText("(worktree wt)");

    await harness.press("3");
    await harness.press("c");
    await harness.waitForText("Checkout");
    await harness.type("held");
    await harness.waitForText("held");
    await harness.press("RETURN");
    // A typed exact local match routes through the shared checkoutLocalBranch,
    // so the worktree-switch offer applies to typed checkouts too (not git's
    // raw "already used by worktree" fatal).
    await harness.waitForText("switch there?");
    expect(repo.git("branch --show-current").trim()).toBe("main"); // no checkout yet
    await harness.press("n");
    await harness.waitForGone("switch there?");
  });

  test("F force-checkout discards local changes after a requireYes confirm", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("branch other");
    // A dirty TRACKED file: plain checkout refuses, force discards it.
    repo.write("src/app.ts", "const dirty = 1;\n");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await selectBranch("other");
    await harness.press("F", { shift: true });
    await harness.waitForText("Force checkout?");
    // requireYes: a bare RETURN must NOT confirm a change-losing checkout.
    await harness.press("RETURN");
    expect(harness.screen()).toContain("Force checkout?");
    expect(repo.git("branch --show-current").trim()).toBe("main");

    await harness.press("y");
    await harness.waitForText("checked out other");
    expect(repo.git("branch --show-current").trim()).toBe("other");
    expect(repo.git("status --porcelain").trim()).toBe(""); // the dirty edit is gone
  });

  test("F on the current branch refuses, no confirm opens", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3"); // main is the only (and head) row
    await harness.press("F", { shift: true });
    await harness.waitForText("already checked out — D discards changes");
    expect(harness.screen()).not.toContain("Force checkout?");
  });

  test("F on a detached-HEAD stand-in refuses (not a branch), no confirm opens", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "b.txt", "b\n", "second commit");
    repo.git("checkout -q --detach HEAD~1"); // synthetic detached row
    harness = await launchApp(repo);
    await harness.waitForText("HEAD detached");

    await harness.press("3");
    await harness.press("<"); // the detached stand-in sorts first
    await harness.press("F", { shift: true });
    // The detached/unborn guard is separate from the isHead one: a synthetic
    // row's display name is a sha/label, not a rev to force-check-out.
    await harness.waitForText("not a branch — nothing to check out");
    expect(harness.screen()).not.toContain("Force checkout?");
  });

  test("r opens the rebase menu; the simple item rebases, autostashing dirty files", async () => {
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
    // The menu replaces the old bare confirm — all three items show.
    await harness.waitForText("Rebase feature onto main");
    await harness.waitForText("replay feature's commits on top of main");
    await harness.waitForText("interactive rebase");
    await harness.waitForText("rebase onto base branch");
    await harness.press("RETURN"); // item 0: simple rebase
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
    await harness.waitForText("Rebase main onto other"); // the menu
    await harness.press("RETURN"); // item 0: the no-op check fires on pick
    await harness.waitForText("already up to date with other");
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

  test("a conflicting rebase pauses; the ops menu aborts back to the original tip", async () => {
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
    await harness.waitForText("Rebase feature onto main"); // the menu, then pick simple
    await harness.press("RETURN");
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

    await harness.press("m");
    await harness.waitForText("rebasing options");
    await harness.press("a");
    await harness.waitForText("Abort rebasing?");
    await harness.press("y");
    await harness.waitForText("aborted rebasing");
    await harness.waitForGone("REBASING");
    // The branch tip is untouched after the abort.
    expect(repo.git("log -1 --format=%s").trim()).toBe("feature readme");
  });

  test("the interactive item opens the plan editor over branch..HEAD, then rebases", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("checkout -qb feature");
    seedCommit(repo, "one.txt", "1\n", "feature one");
    seedCommit(repo, "two.txt", "2\n", "feature two");
    repo.git("checkout -q main");
    seedCommit(repo, "main.txt", "m\n", "main advance");
    repo.git("checkout -q feature");
    harness = await launchApp(repo);
    await harness.waitForText("feature two");

    await selectBranch("main");
    await harness.press("r");
    await harness.waitForText("Rebase feature onto main");
    await harness.press("j"); // → interactive rebase
    await harness.press("RETURN");
    // The plan editor spans exactly main..HEAD: feature's two commits, nothing
    // from main.
    await harness.waitForText("Rebase plan:");
    await harness.waitForText("feature two");
    await harness.waitForText("feature one");
    expect(harness.screen()).not.toContain("main advance");
    await harness.press("RETURN");
    await harness.waitForText("Execute rebase plan?");
    await harness.press("y");
    await harness.waitForText("rebased");

    // feature's commits now sit linearly on top of main's advance.
    expect(repo.git("log --format=%s").trim().split("\n")).toEqual([
      "feature two",
      "feature one",
      "main advance",
      "initial commit",
    ]);
  });

  test("the base-branch item rebases onto the detected base, not the selected row", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("branch decoy"); // a distinct row at the initial commit to select
    repo.git("checkout -qb feature");
    seedCommit(repo, "feature.txt", "f\n", "feature work");
    repo.git("checkout -q main");
    seedCommit(repo, "main.txt", "m\n", "main advance");
    seedBareRemote(repo, "origin");
    repo.git("push -q -u origin main"); // origin/main = initial + main advance
    repo.git("checkout -q feature");
    harness = await launchApp(repo);
    await harness.waitForText("feature work");

    await selectBranch("decoy");
    await harness.press("r");
    await harness.waitForText("Rebase feature onto decoy");
    await harness.waitForText("rebase onto base branch (origin/main)");
    await harness.press("j"); // → interactive rebase
    await harness.press("j"); // → rebase onto base branch
    await harness.press("RETURN");
    // Landed on origin/main (carries "main advance"), NOT the selected decoy
    // (which is the bare initial commit).
    await harness.waitForText("rebased feature onto origin/main");
    expect(repo.git("log --format=%s").trim().split("\n")).toEqual([
      "feature work",
      "main advance",
      "initial commit",
    ]);
  });

  test("the base-branch item is muted and inert when no base branch exists", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("branch -m main trunk"); // no main/master anywhere → no base
    repo.git("checkout -qb feature");
    seedCommit(repo, "feature.txt", "f\n", "feature work");
    harness = await launchApp(repo);
    await harness.waitForText("feature work");

    await selectBranch("trunk");
    await harness.press("r");
    await harness.waitForText("Rebase feature onto trunk");
    await harness.press("j"); // → interactive rebase
    await harness.press("j"); // → rebase onto base branch (disabled)
    await harness.press("RETURN");
    // The reason surfaces as a notice and the menu stays open.
    await harness.waitForText("could not determine base branch");
    expect(harness.screen()).toContain("Rebase feature onto trunk");
    // Nothing ran: HEAD is untouched, no rebase in progress.
    expect(repo.git("log -1 --format=%s").trim()).toBe("feature work");
  });

  test("the base-branch item is inert when the SELECTED branch is the base itself", async () => {
    // The base resolves to refs/heads/main (local-only), whose short name
    // equals the selected row — the second disabled reason. Pins shortenRef:
    // a full refname that stopped shortening would leave the item enabled.
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("checkout -qb feature");
    seedCommit(repo, "feature.txt", "f\n", "feature work");
    harness = await launchApp(repo);
    await harness.waitForText("feature work");

    await selectBranch("main");
    await harness.press("r");
    await harness.waitForText("Rebase feature onto main");
    await harness.press("j"); // → interactive rebase
    await harness.press("j"); // → rebase onto base branch (disabled: IS the base)
    await harness.press("RETURN");
    await harness.waitForText("main is the base branch");
    expect(harness.screen()).toContain("Rebase feature onto main");
    expect(repo.git("log -1 --format=%s").trim()).toBe("feature work");
  });

  test("the simple item preserves a merge commit in the rebased range", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("checkout -qb feature");
    seedCommit(repo, "f1.txt", "1\n", "feature one");
    repo.git("checkout -qb side");
    seedCommit(repo, "s1.txt", "s\n", "side one");
    repo.git("checkout -q feature");
    repo.git('merge --no-ff --no-edit -m "merge side" side');
    repo.git("checkout -q main");
    seedCommit(repo, "main.txt", "m\n", "main advance");
    repo.git("checkout -q feature");
    harness = await launchApp(repo);
    await harness.waitForText("merge side");

    await selectBranch("main");
    await harness.press("r");
    await harness.waitForText("Rebase feature onto main");
    await harness.press("RETURN"); // item 0: simple rebase (--rebase-merges)
    await harness.waitForText("rebased feature onto main");

    // The rebase landed on main's advance AND the merge survived (topology
    // re-created rather than linearized).
    expect(repo.git("log --format=%s").trim()).toContain("main advance");
    expect(Number(repo.git("rev-list --merges --count HEAD").trim())).toBeGreaterThan(0);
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
    await harness.waitForText("Publish main to which remote?");
    await harness.press("RETURN"); // origin
    await harness.waitForText("published main to origin/main");
    expect(execSync(`git log --format=%s -1`, { cwd: remote, encoding: "utf8" })).toContain(
      "initial commit",
    );
    fs.rmSync(remote, { recursive: true, force: true });
  });

  test("P on an unpublished branch with two remotes publishes where the picker says", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const origin = seedBareRemote(repo, "origin");
    const fork = seedBareRemote(repo, "fork");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.type("P");
    await harness.waitForText("Publish main to which remote?");
    await harness.press("j"); // origin sorts first; pick fork
    await harness.press("RETURN");
    await harness.waitForText("published main to fork/main");

    expect(execSync("git log --format=%s -1 main", { cwd: fork, encoding: "utf8" })).toContain(
      "initial commit",
    );
    expect(() =>
      execSync("git rev-parse --verify main", { cwd: origin, stdio: "ignore" }),
    ).toThrow();
    expect(repo.git("rev-parse --abbrev-ref main@{u}").trim()).toBe("fork/main");
  });

  test("P on a branch that already has an upstream never asks", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedBareRemote(repo, "origin");
    seedBareRemote(repo, "fork");
    repo.git("push -q -u origin main");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.type("P");
    // Two remotes, but the branch already tracks one — asking here would let a
    // plain push silently re-point the upstream.
    await harness.waitForText("pushed main");
    expect(harness.screen()).not.toContain("which remote?");
    expect(repo.git("rev-parse --abbrev-ref main@{u}").trim()).toBe("origin/main");
  });

  test("P publishes under a different branch name via publish as…", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const origin = seedBareRemote(repo, "origin");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.type("P");
    await harness.waitForText("Publish main to which remote?");
    // One remote, but the menu still shows: the escape hatch has to be
    // reachable in the repo shape that has a single remote.
    await harness.press("j"); // → publish as…
    await harness.press("RETURN");
    await harness.waitForText("Publish main as");
    // Prefilled "origin main" — replace the branch half.
    for (let i = 0; i < "main".length; i++) {
      await harness.press("BACKSPACE");
    }
    await harness.type("feature/thing");
    await harness.press("RETURN");
    await harness.waitForText("published main to origin/feature/thing");

    expect(repo.git("rev-parse --abbrev-ref main@{u}").trim()).toBe("origin/feature/thing");
    expect(
      execSync('git branch --format="%(refname:short)"', { cwd: origin, encoding: "utf8" }).trim(),
    ).toBe("feature/thing");
  });

  test("P honours push.default=current instead of asking", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedBareRemote(repo, "origin");
    seedBareRemote(repo, "fork");
    repo.git("config push.default current");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.type("P");
    // Two remotes would normally open the picker; the config already answers it.
    await harness.waitForText("published main");
    expect(harness.screen()).not.toContain("which remote?");
    expect(repo.git("rev-parse --abbrev-ref main@{u}").trim()).toBe("origin/main");
  });

  test("a rejected push with a live tracking ref sends the user to fetch, not to force", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const origin = seedBareRemote(repo, "origin");
    repo.git("push -q -u origin main");
    // Someone else advances the remote; our tracking ref stays where it was, so
    // the rejection is a surprise and OUR ref is the stale one.
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "stage-theirs-"));
    try {
      execSync(`git clone -q ${JSON.stringify(origin)} ${JSON.stringify(work)}`);
      execSync("git -c user.email=o@o -c user.name=o commit -q --allow-empty -m theirs", {
        cwd: work,
      });
      execSync("git push -q", { cwd: work });
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
    repo.git("commit -q --allow-empty -m ours");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.type("P");
    await harness.waitForText("the remote has moved");
    // No force offer at all — forcing on a stale ref clobbers unseen commits.
    expect(harness.screen()).not.toContain("Overwrite the remote branch?");
  });

  test("a later P keeps going to the renamed upstream, not a same-named branch", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const origin = seedBareRemote(repo, "origin");
    // The state publish-as creates, plus the config that used to silently
    // redirect the next push to a second remote branch called "main".
    repo.git("push -q --set-upstream origin refs/heads/main:feature/thing");
    repo.git("config push.default current");
    repo.git("commit -q --allow-empty -m second");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.type("P");
    await harness.waitForText("pushed main to origin/feature/thing");
    expect(harness.screen()).not.toContain("which remote?");

    expect(
      execSync('git branch --format="%(refname:short)"', { cwd: origin, encoding: "utf8" }).trim(),
    ).toBe("feature/thing");
    expect(
      execSync("git log --format=%s -1 feature/thing", { cwd: origin, encoding: "utf8" }),
    ).toContain("second");
  });

  test("P offers a lease up front when the branch is already known to be behind", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const origin = seedBareRemote(repo, "origin");
    repo.git("push -q -u origin main");
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "stage-ahead-"));
    try {
      execSync(`git clone -q ${JSON.stringify(origin)} ${JSON.stringify(work)}`);
      execSync("git -c user.email=o@o -c user.name=o commit -q --allow-empty -m theirs", {
        cwd: work,
      });
      execSync("git push -q", { cwd: work });
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
    // Fetched, so the tracking ref KNOWS we are behind — the state where a lease
    // is both meaningful and enforceable.
    repo.git("fetch -q origin");
    repo.git("commit -q --allow-empty -m ours");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.type("P");
    // Titled for what it is: nothing has been pushed or rejected yet.
    await harness.waitForText("Force push with lease?");
    expect(harness.screen()).toContain("main is behind origin/main");
    await harness.press("y");
    await harness.waitForText("pushed main to origin/main");
    expect(execSync("git log --format=%s -1 main", { cwd: origin, encoding: "utf8" })).toContain(
      "ours",
    );
  });

  test("disableForcePushing suppresses the up-front lease offer", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const origin = seedBareRemote(repo, "origin");
    repo.git("push -q -u origin main");
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "stage-nofp-"));
    try {
      execSync(`git clone -q ${JSON.stringify(origin)} ${JSON.stringify(work)}`);
      execSync("git -c user.email=o@o -c user.name=o commit -q --allow-empty -m theirs", {
        cwd: work,
      });
      execSync("git push -q", { cwd: work });
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
    repo.git("fetch -q origin");
    repo.git("commit -q --allow-empty -m ours");
    harness = await launchApp(repo, { disableForcePushing: true });
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.type("P");
    await harness.waitForText("force pushing is disabled");
    expect(harness.screen()).not.toContain("Force push with lease?");
    // Refused outright, so the remote still holds only their commit.
    expect(execSync("git log --format=%s -1 main", { cwd: origin, encoding: "utf8" })).toContain(
      "theirs",
    );
  });

  test("disableForcePushing suppresses the overwrite offer after a rejection", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const fork = seedBareRemote(repo, "fork");
    // fork already holds a main this branch is behind, so publishing is rejected.
    repo.git("checkout -q -b other");
    repo.write("x.txt", "x\n");
    repo.git("add -A");
    repo.git('commit -qm "fork work"');
    repo.git("push -q fork other:main");
    repo.git("checkout -q main");
    harness = await launchApp(repo, { disableForcePushing: true });
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.type("P");
    await harness.waitForText("Publish main to which remote?");
    await harness.press("RETURN"); // fork, the only remote
    await harness.waitForText("force pushing is disabled");
    expect(harness.screen()).not.toContain("Overwrite the remote branch?");
    expect(execSync("git log --format=%s -1 main", { cwd: fork, encoding: "utf8" })).toContain(
      "fork work",
    );
  });

  test("publish as… refuses input that is not '<remote> <branch>'", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedBareRemote(repo, "origin");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.type("P");
    await harness.waitForText("Publish main to which remote?");
    await harness.press("j");
    await harness.press("RETURN");
    await harness.waitForText("Publish main as");
    for (let i = 0; i < "origin main".length; i++) {
      await harness.press("BACKSPACE");
    }
    await harness.type("origin");
    await harness.press("RETURN");
    await harness.waitForText("expected '<remote> <branch>'");
    expect(() => repo.git("rev-parse --abbrev-ref main@{u}")).toThrow();
  });

  test("the force retry lands on the picked remote, not a re-picked one", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const origin = seedBareRemote(repo, "origin");
    const fork = seedBareRemote(repo, "fork");
    // Give fork a main the local branch is behind, so the publish is rejected.
    repo.git("checkout -q -b other");
    repo.write("x.txt", "x\n");
    repo.git("add -A");
    repo.git('commit -qm "fork work"');
    repo.git("push -q fork other:main");
    repo.git("checkout -q main");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.type("P");
    await harness.waitForText("Publish main to which remote?");
    await harness.press("j"); // → fork
    await harness.press("RETURN");
    await harness.waitForText("Overwrite the remote branch?");

    await harness.press("y");
    await harness.waitForText("published main to fork/main");
    // The retry must land where the FIRST attempt was aimed; a re-picked remote
    // could force-push somewhere never confirmed.
    expect(repo.git("rev-parse --abbrev-ref main@{u}").trim()).toBe("fork/main");
    expect(execSync("git log --format=%s -1 main", { cwd: fork, encoding: "utf8" })).toContain(
      "initial commit",
    );
    expect(
      execSync('git branch --format="%(refname:short)"', {
        cwd: origin,
        encoding: "utf8",
      }).trim(),
    ).toBe("");
  });

  test("P with no remotes refuses instead of inventing one", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.type("P");
    await harness.waitForText("no remotes configured");
  });

  test("P with a single remote still opens the menu, so publish as… stays reachable", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const only = seedBareRemote(repo, "upstream");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.type("P");
    // Auto-pick would hide the rename escape hatch in the commonest repo shape.
    await harness.waitForText("Publish main to which remote?");
    expect(harness.screen()).toContain("publish as…");
    await harness.press("RETURN"); // upstream — the sole remote, and NOT named origin
    await harness.waitForText("published main to upstream/main");
    expect(execSync("git log --format=%s -1 main", { cwd: only, encoding: "utf8" })).toContain(
      "initial commit",
    );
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
    expect(harness.screen()).not.toContain("r rebase"); // the branches-slot footer hint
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

    await harness.press("u");
    await harness.waitForText("not a branch — no upstream to set");
    expect(harness.screen()).not.toContain("Upstream of ");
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
    // seedCommit is an EXTERNAL mutation (worktree write + commit). The worktree
    // write alone only runs the worktree-class loaders (status/files); the
    // branch ahead/behind count is .git-derived and reloads on a FULL refresh.
    // Force one deterministically rather than racing whether fs.watch delivers
    // the coincident .git/index event inside the 300ms debounce (flaky under
    // load). Refresh is R (Shift+r), but the branches panel shadows it with
    // rename — so refresh from the files panel, then return to branches.
    await harness.press("2");
    await harness.press("R");
    await harness.press("3");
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

  test("s sorts branches, persists the choice, and the cursor keeps its branch", async () => {
    const restoreConfigHome = claimTempConfigHome("stage-branchsort-");
    try {
      await runBranchSortFlow();
    } finally {
      restoreConfigHome();
    }
  });

  async function runBranchSortFlow() {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    // Committer dates are SECOND-granular and ties fall back to refname, so
    // without explicit ones date order WOULD EQUAL alphabetical and this test
    // would pass with the sort doing nothing. Dated in the past, main's own
    // initial commit stays newest: date order is main · zulu · alpha,
    // alphabetical is alpha · main · zulu.
    // execSync with an EXPLICIT env: under bun, mutating process.env does not
    // reach an already-inheriting child, so repo.git cannot carry the dates.
    const commitAt = (message: string, when: string) =>
      execSync(`git commit -q --allow-empty -m ${message}`, {
        cwd: repo.root,
        encoding: "utf8",
        env: { ...process.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when },
      });
    repo.git("checkout -qb alpha");
    commitAt("alpha", "2026-01-02T00:00:00Z");
    repo.git("checkout -qb zulu");
    commitAt("zulu", "2026-01-03T00:00:00Z");
    harness = await launchApp(repo);
    await harness.waitForText("zulu");

    await harness.press("3");
    await harness.press("s");
    await harness.waitForText("Sort local branches");
    // recency · alphabetical · date, cursor on the active one (date).
    await harness.waitForText("--sort=refname");
    await harness.press("k"); // date → alphabetical
    await harness.press("RETURN");

    // "2/3" IS the settle signal, and a single-needle wait (the battle-tested
    // primitive) rather than a compound frame-scrape: the cursor opened on main
    // at 1/3 (date order = main·zulu·alpha), and it can only read 2/3 AFTER the
    // re-sort lands AND restoreSelection moves main to row 1 — which is exactly
    // the cursor-follows-its-branch behaviour under test. So when 2/3 shows, the
    // order is already alphabetical and scraping it below is race-free.
    // (A compound "alpha-at-row-0 AND 2/3" waitUntil flaked under the loaded
    // gate — order correctness itself is golden-tested in branches.test.ts, so
    // the flow test does not re-verify it in a race.)
    await harness.waitForText("2/3");
    const branchRows = harness
      .screen()
      .split("\n")
      .map((line) => line.trim())
      // A branch ROW is "<name> <n> <unit> ago" — the name DIRECTLY followed by
      // the date; matching `name.*ago` also caught the status line "zulu (no
      // upstream) … 1 second ago" once the main pane painted its timestamps.
      .filter((line) => /^\*?\s*(alpha|main|zulu)\s+\d+\s+\w+\s+ago/.test(line));
    // main was row 1 under date order and, having followed its branch, is row 2
    // under alphabetical — alpha·main·zulu.
    expect(branchRows[0]).toContain("alpha");
    expect(branchRows[1]).toContain("main");
    expect(branchRows[2]).toContain("zulu");
    // The pick persists like every other pref (settings.test.tsx owns the
    // options-row path; this pins the MENU's write).
    await flushConfigWrites();
    expect(JSON.parse(fs.readFileSync(configPath(), "utf8"))).toMatchObject({
      git: { localBranchSortOrder: "alphabetical" },
    });
  }

  test("r renames a stash, which lands it at the top with the cursor on it", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("src/app.ts", "first\n");
    repo.git("stash push -q -m one");
    repo.write("src/app.ts", "second\n");
    repo.git("stash push -q -m two");
    harness = await launchApp(repo);
    await harness.waitForText("On main: two");

    // Rename the OLDER stash (row 2): the interesting case, since re-storing
    // it moves it past the newer one.
    await harness.press("5");
    await harness.press("j");
    await harness.press("r");
    await harness.waitForText("Rename stash@{1}");
    // The prompt prefills the summary; clear it and type a new one.
    for (let i = 0; i < 20; i += 1) {
      await harness.press("BACKSPACE");
    }
    for (const char of "parked work") {
      await harness.press(char);
    }
    await harness.press("RETURN");
    await harness.waitForText("renamed — now stash@{0}");

    const list = repo.git("stash list --format=%gs").split("\n").filter(Boolean);
    expect(list).toEqual(["parked work", "On main: two"]);
    // The panel's own reload is the settle signal — the git assertion above
    // lands before the refresh repaints the list.
    const frame = await harness.waitForText("parked work");
    // The cursor followed the entry to the top rather than staying on row 2.
    expect(frame).toContain("1/2");
  });

  test("y yanks the registry text in branches, stash, and files", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("src/app.ts", "dirty\n");
    repo.git("stash push -q -m parked");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.press("o", { ctrl: true });
    await harness.waitForText("yanked main");

    await harness.press("5");
    await harness.press("o", { ctrl: true });
    await harness.waitForText("yanked stash@{0}");

    // Commits keeps `y` for the ATTRIBUTE MENU — lazygit's split, where <c-o>
    // copies the row's value directly and y offers sha/subject/message/author.
    await harness.press("4");
    await harness.press("y");
    await harness.waitForText("Yank from");
    await harness.press("RETURN");
    await harness.waitForText(`yanked ${repo.git("rev-parse --short HEAD").trim()}`);
  });
});

// Feature 1 (URL-derived browser/PR verbs). The URL STRINGS are golden-tested
// in core/hostingService.test.ts; these assert the UI wiring and the guard/
// notice branches — none of which spawn a browser (the open path does, so it
// stays out of the harness deliberately). copyToClipboard is a no-op without a
// TTY but still returns true, so the copy notice fires.
describe("forge PR verbs (o / O / ctrl+y)", () => {
  // github origin + an upstream on main, without needing a real remote ref:
  // for-each-ref reads %(upstream) straight from branch.<name>.{remote,merge}.
  const seedGithubOrigin = (repo: ReturnType<typeof createFixtureRepo>, url: string) => {
    repo.git(`remote add origin ${JSON.stringify(url)}`);
    repo.git("config branch.main.remote origin");
    repo.git("config branch.main.merge refs/heads/main");
  };

  test("ctrl+y copies the PR url for a branch with an upstream", async () => {
    const repo = createFixtureRepo();
    seedCommit(repo, "a.txt", "a\n", "initial commit");
    seedGithubOrigin(repo, "git@github.com:owner/repo.git");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3"); // branches — main is the sole branch, selected
    await harness.press("y", { ctrl: true });
    await harness.waitForText("copied pr url");
  });

  test("o on a branch with no upstream reports it, without opening anything", async () => {
    const repo = createFixtureRepo();
    seedCommit(repo, "a.txt", "a\n", "initial commit");
    repo.git("remote add origin git@github.com:owner/repo.git"); // no upstream set
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.press("o");
    await harness.waitForText("no upstream — push the branch first");
  });

  test("O opens the PR options menu with from → to items", async () => {
    const repo = createFixtureRepo();
    seedCommit(repo, "a.txt", "a\n", "initial commit");
    seedGithubOrigin(repo, "git@github.com:owner/repo.git");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.press("O", { shift: true });
    await harness.waitForText("Create pull request");
    await harness.waitForText("main → default branch");
    await harness.waitForText("main → target branch");
    await harness.press("ESCAPE");
  });

  test("o on an unsupported host reports it (no browser spawn)", async () => {
    const repo = createFixtureRepo();
    seedCommit(repo, "a.txt", "a\n", "initial commit");
    seedGithubOrigin(repo, "git@example.com:owner/repo.git"); // not a known forge
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.press("o");
    await harness.waitForText("unsupported git host");
  });

  test("o on a detached HEAD refuses (not a branch), like fast-forward", async () => {
    const repo = createFixtureRepo();
    seedCommit(repo, "a.txt", "a\n", "initial commit");
    seedCommit(repo, "b.txt", "b\n", "second commit");
    repo.git("remote add origin git@github.com:owner/repo.git");
    repo.git("checkout -q --detach HEAD~1"); // synthetic detached row, isHead
    harness = await launchApp(repo);
    await harness.waitForText("HEAD detached");

    await harness.press("3");
    await harness.press("o");
    await harness.waitForText("not a branch — nothing to open");
  });

  test("commits o with no remote reports no remote", async () => {
    const repo = createFixtureRepo();
    seedCommit(repo, "a.txt", "a\n", "initial commit");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("4"); // commits
    await harness.press("o");
    await harness.waitForText("no remote — nothing to open");
  });
});

describe("pull mode (p on branches)", () => {
  test("pullMode rebase pulls a diverged branch linear through the UI", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const origin = seedBareRemote(repo, "origin");
    repo.git("push -q -u origin main");
    // Advance the remote from a second clone; cleanup chains into dispose.
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "stage-pull-other-"));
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
    // A local commit on its OWN file: diverged, but conflict-free to replay.
    repo.write("local.txt", "local\n");
    repo.git("add -A");
    repo.git("commit -qm local-work");

    harness = await launchApp(repo, { pullMode: "rebase" });
    await harness.waitForText("local-work");
    await harness.press("3"); // branches
    await harness.press("p");
    await harness.waitForText("pulled");
    // Linear: the local commit replayed on top, no merge commit minted.
    expect(repo.git("log --merges").trim()).toBe("");
    expect(repo.git("log --format=%s -1")).toContain("local-work");
    expect(repo.git("log --format=%s")).toContain("advance");
  });
});

describe("merge options menu (m on branches)", () => {
  /** side diverges conflict-free; main advances so ff is impossible. */
  function seedMergeable(repo: ReturnType<typeof createFixtureRepo>) {
    seedBasicRepo(repo);
    repo.git("checkout -q -b side");
    repo.write("side.txt", "side\n");
    repo.git("add -A");
    repo.git("commit -qm side-work");
    repo.git("checkout -q main");
    repo.write("main.txt", "main\n");
    repo.git("add -A");
    repo.git("commit -qm main-work");
  }

  test("m opens the menu; squash merge stages without committing", async () => {
    const repo = createFixtureRepo();
    seedMergeable(repo);
    harness = await launchApp(repo);
    await harness.waitForText("main-work");

    await harness.press("3");
    await harness.press("j"); // main → side (committerdate-desc; main-work is newest)
    await harness.waitForText("side");
    await harness.press("m", { shift: true });
    await harness.waitForText("squash merge");
    await harness.press("j");
    await harness.press("j"); // merge → --no-ff → squash
    await harness.press("RETURN");
    await harness.waitForText("squash-merged side — staged, commit when ready");
    expect(repo.git("log --merges").trim()).toBe(""); // no commit minted
    expect(repo.git("log --format=%s -1")).toContain("main-work");
    expect(repo.git("diff --cached --name-only")).toContain("side.txt");
  });

  test("a conflicted squash shows its own notice; resolve → stage → commit recovers", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    // BOTH sides edit README.md: the squash conflicts.
    repo.git("checkout -q -b side");
    repo.write("README.md", "# side\n");
    repo.git("commit -qam side-work");
    repo.git("checkout -q main");
    repo.write("README.md", "# main\n");
    repo.git("commit -qam main-work");
    harness = await launchApp(repo);
    await harness.waitForText("main-work");

    await harness.press("3");
    await harness.press("j");
    await harness.press("m", { shift: true });
    await harness.waitForText("squash merge");
    await harness.press("j");
    await harness.press("j");
    await harness.press("RETURN");
    // No MERGE_HEAD exists (squash writes none) — the custom marker
    // interceptor must speak, not the generic conflict banner or a raw ✗.
    await harness.waitForText("squash conflict — resolve files, stage, then commit");
    expect(fs.existsSync(path.join(repo.root, ".git", "MERGE_HEAD"))).toBe(false);

    // The advertised way out: resolve on disk, stage, commit. Focus files
    // FIRST — R in the branches context is rename, not refresh.
    await harness.press("2");
    repo.write("README.md", "# resolved\n");
    await harness.type("R");
    await harness.waitForText("UU README.md");
    await harness.press(" ");
    await harness.waitForText("staged README.md");
    await harness.press("c");
    await harness.waitForText("Commit");
    await harness.type("squash of side");
    await harness.press("s", { ctrl: true });
    await harness.waitForText("committed: squash of side");
    // The commit clears every squash marker.
    expect(fs.existsSync(path.join(repo.root, ".git", "SQUASH_MSG"))).toBe(false);
    expect(repo.git("log --format=%s -1")).toContain("squash of side");
  });

  test("--no-ff mints a merge commit", async () => {
    const repo = createFixtureRepo();
    seedMergeable(repo);
    harness = await launchApp(repo);
    await harness.waitForText("main-work");

    await harness.press("3");
    await harness.press("j");
    await harness.press("m", { shift: true });
    await harness.waitForText("merge --no-ff");
    await harness.press("j"); // merge → --no-ff
    await harness.press("RETURN");
    await harness.waitForText("merged side into main");
    expect(repo.git("log --merges --format=%s").trim()).not.toBe("");
  });
});

describe("move commits to new branch (N on branches)", () => {
  test("on main (the base) skips the menu and stacks straight from the prompt", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo); // main @ initial commit
    seedBareRemote(repo, "origin");
    repo.git("push -q -u origin main"); // upstream set, in sync
    seedCommit(repo, "one.txt", "1\n", "unpushed one");
    seedCommit(repo, "two.txt", "2\n", "unpushed two"); // main is now ↑2
    const upstreamSha = repo.git("rev-parse origin/main").trim();
    harness = await launchApp(repo);
    // Sync on the track glyph the gate reads, not a subject (the fast-forward
    // precedent — the panel data races the main-pane log).
    await harness.waitForText("↑2");

    await harness.press("3");
    await harness.press("N", { shift: true });
    // On the base itself an off-base replay is meaningless, so no menu opens —
    // the stacked name prompt appears directly.
    await harness.waitForText("move 2 commits — main resets to origin/main");
    expect(harness.screen()).not.toContain("Move commits to new branch"); // no menu
    await harness.type("rescue");
    await harness.press("RETURN");
    await harness.waitForText("moved 2 commits to rescue");

    expect(repo.git("branch --show-current").trim()).toBe("rescue");
    // main rewound to its upstream; the unpushed commits live on the new branch.
    expect(repo.git("rev-parse main").trim()).toBe(upstreamSha);
    expect(repo.git("log rescue --format=%s").trim().split("\n")).toEqual([
      "unpushed two",
      "unpushed one",
      "initial commit",
    ]);
  });

  test("on a feature branch the menu offers both variants; off-base replays onto main", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo); // main @ initial commit
    seedBareRemote(repo, "origin");
    repo.git("push -q -u origin main");
    repo.git("checkout -qb feature");
    repo.git("push -q -u origin feature"); // origin/feature @ initial commit
    repo.git("checkout -q main");
    seedCommit(repo, "adv.txt", "a\n", "main advance"); // main moves past feature's base
    repo.git("checkout -q feature");
    seedCommit(repo, "f1.txt", "f\n", "feature one");
    seedCommit(repo, "f2.txt", "g\n", "feature two"); // feature is ↑2 vs origin/feature
    const featureUpstream = repo.git("rev-parse origin/feature").trim();
    harness = await launchApp(repo);
    await harness.waitForText("↑2");

    await harness.press("3");
    await harness.press("N", { shift: true });
    // A base distinct from the current branch → the two-item menu, off-base first.
    await harness.waitForText("Move commits to new branch");
    await harness.waitForText("new branch from main");
    await harness.waitForText("new branch stacked on feature");
    await harness.press("RETURN"); // top item (off-base) is preselected
    await harness.waitForText("2 commits onto main — feature resets to origin/feature");
    await harness.type("moved-off");
    await harness.press("RETURN");
    await harness.waitForText("moved 2 commits to moved-off");

    expect(repo.git("branch --show-current").trim()).toBe("moved-off");
    // The new branch = main's tip with feature's commits replayed on top.
    expect(repo.git("log moved-off --format=%s").trim().split("\n")).toEqual([
      "feature two",
      "feature one",
      "main advance",
      "initial commit",
    ]);
    // feature reset to its upstream — its unpushed commits are gone from it.
    expect(repo.git("rev-parse feature").trim()).toBe(featureUpstream);
    expect(repo.git("log feature --format=%s").trim()).toBe("initial commit");
  });

  test("no upstream is gated before any modal opens", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "one.txt", "1\n", "some work"); // commits, but nothing pushed
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.press("N", { shift: true });
    await harness.waitForText("no upstream — nothing is unpushed");
    expect(harness.screen()).not.toContain("Move commits to new branch"); // no menu
    expect(harness.screen()).not.toContain("resets to"); // no name prompt either
    expect(repo.git("branch --show-current").trim()).toBe("main");
  });

  test("esc at the menu and esc at the prompt mutate nothing", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedBareRemote(repo, "origin");
    repo.git("push -q -u origin main");
    repo.git("checkout -qb feature");
    repo.git("push -q -u origin feature");
    seedCommit(repo, "f1.txt", "f\n", "feature one");
    seedCommit(repo, "f2.txt", "g\n", "feature two"); // ↑2
    const headBefore = repo.git("rev-parse HEAD").trim();
    harness = await launchApp(repo);
    await harness.waitForText("↑2");

    await harness.press("3");
    // esc at the menu.
    await harness.press("N", { shift: true });
    await harness.waitForText("Move commits to new branch");
    await harness.press("ESCAPE");
    await harness.waitForGone("Move commits to new branch");
    expect(repo.git("rev-parse HEAD").trim()).toBe(headBefore);
    expect(repo.git("branch --show-current").trim()).toBe("feature");

    // esc at the name prompt (after picking off-base).
    await harness.press("N", { shift: true });
    await harness.waitForText("Move commits to new branch");
    await harness.press("RETURN");
    await harness.waitForText("2 commits onto main — feature resets to origin/feature");
    await harness.press("ESCAPE");
    await harness.waitForGone("2 commits onto main — feature resets to origin/feature");
    expect(repo.git("rev-parse HEAD").trim()).toBe(headBefore);
    expect(repo.git("branch --show-current").trim()).toBe("feature");
  });

  test("N acts on the checked-out branch, not the highlighted row", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo); // main @ initial commit (real-time date → oldest here)
    seedBareRemote(repo, "origin");
    repo.git("push -q -u origin main");
    // Explicit committer dates pin the -committerdate panel order so ONE `j`
    // lands on a known non-head row instead of racing second-granularity ties.
    const commitAt = (file: string, content: string, message: string, date: string) => {
      fs.writeFileSync(path.join(repo.root, file), content);
      execSync(`git add -A && git commit -qm ${JSON.stringify(message)}`, {
        cwd: repo.root,
        env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
      });
    };
    // A branch with NO upstream, dated below feature so it sits at index 1.
    repo.git("checkout -qb sidework");
    commitAt("s.txt", "s\n", "side work", "2028-01-01T00:00:00");
    // The checked-out branch: an upstream and two unpushed commits, dated
    // newest so it tops the recency sort (index 0, the initial selection).
    repo.git("checkout -q main");
    repo.git("checkout -qb feature");
    repo.git("push -q -u origin feature");
    commitAt("f1.txt", "f\n", "feature one", "2030-01-01T00:00:00");
    commitAt("f2.txt", "g\n", "feature two", "2030-01-02T00:00:00"); // feature ↑2
    harness = await launchApp(repo);
    await harness.waitForText("↑2");

    await harness.press("3");
    // Highlight OFF the checked-out branch onto sidework (a non-head row with
    // no upstream). N must still resolve HEAD (feature), never this selection.
    await harness.press("j");
    await harness.press("N", { shift: true });
    // Proof HEAD was used: the menu opens against feature (↑2, base main
    // distinct from it) and names feature in the stacked label. A regression
    // reading the selected row would hit sidework's missing upstream and
    // refuse with "no upstream" — no menu at all.
    await harness.waitForText("Move commits to new branch");
    await harness.waitForText("new branch stacked on feature");
    expect(harness.screen()).not.toContain("no upstream");

    await harness.press("ESCAPE");
    await harness.waitForGone("Move commits to new branch");
    expect(repo.git("branch --show-current").trim()).toBe("feature");
  });

  test("behind upstream is gated: pull first, no modal", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedBareRemote(repo, "origin");
    seedCommit(repo, "one.txt", "1\n", "pushed work");
    repo.git("push -q -u origin main");
    repo.git("reset -q --hard HEAD~1"); // main is now ↓1, ahead 0
    harness = await launchApp(repo);
    await harness.waitForText("↓1");

    await harness.press("3");
    await harness.press("N", { shift: true });
    await harness.waitForText("behind upstream — pull first");
    expect(harness.screen()).not.toContain("Move commits to new branch");
    expect(harness.screen()).not.toContain("resets to");
    expect(repo.git("branch --show-current").trim()).toBe("main");
  });

  test("in sync with upstream is gated: nothing unpushed, no modal", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedBareRemote(repo, "origin");
    repo.git("push -q -u origin main"); // upstream at tip — ahead 0, behind 0
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.press("N", { shift: true });
    await harness.waitForText("no unpushed commits to move");
    expect(harness.screen()).not.toContain("Move commits to new branch");
    expect(harness.screen()).not.toContain("resets to");
  });

  test("detached HEAD is gated: terse notice, not the mutation's raw error", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedBareRemote(repo, "origin");
    repo.git("push -q -u origin main");
    repo.git("checkout -q --detach");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("3");
    await harness.press("N", { shift: true });
    await harness.waitForText("not on a branch — nothing to move");
    expect(harness.screen()).not.toContain("Move commits to new branch");
    expect(harness.screen()).not.toContain("resets to");
  });
});
