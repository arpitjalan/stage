/**
 * The explorer's REVISION LENS: `t` on a commit (commits panel or branch
 * log) or a branch pins the explorer to that rev — tree via ls-tree, file
 * content via readBlobAt, decorations = what the commit touched / how the
 * branch diverges from HEAD. v flips to the rev's diff slice; esc peels
 * back to the worktree explorer.
 */

import { afterEach, expect, test } from "bun:test";
import { createFixtureRepo, launchApp, type AppHarness } from "./harness";

let harness: AppHarness | null = null;

afterEach(async () => {
  await harness?.dispose();
  harness = null;
});

/** Two commits: first adds a.txt + stay.txt + sub/b.txt; second edits a.txt
 *  and DELETES sub/b.txt (stay.txt untouched). Worktree adds new.txt. */
function seedHistoryRepo() {
  const repo = createFixtureRepo();
  repo.write("a.txt", "one\n");
  repo.write("stay.txt", "keep\n");
  repo.write("sub/b.txt", "b\n");
  repo.git("add -A");
  repo.git('commit -qm "first"');
  repo.write("a.txt", "one\ntwo\n");
  repo.git("rm -q sub/b.txt");
  repo.git("add a.txt");
  repo.git('commit -qm "second"');
  repo.write("new.txt", "untracked\n");
  return repo;
}

test("t on a commit pins the explorer to that rev; esc peels back to the worktree", async () => {
  const repo = seedHistoryRepo();
  const firstShort = repo.git("rev-parse --short HEAD~1").trim();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("new.txt"); // data loaded

  await harness.press("4"); // commits panel: rows second(0), first(1)
  await harness.waitForText("first");
  expect(harness.screen()).toContain("U browse tree"); // footer advertises it
  await harness.press("j");
  await harness.press("u", { shift: true });
  // Wait on the TREE, not the title — the listing loads async behind it.
  const lens = await harness.waitForText("▸  sub/");
  // The tree AT the first commit: sub/ exists (b.txt not yet deleted),
  // new.txt (untracked, worktree-only) does not.
  expect(lens).toContain(`Explorer @ ${firstShort}`);
  // The pane rebuilds BEHIND the tree, so a frame with the lens listing can
  // still hold the worktree file's diff — wait it out rather than asserting
  // on this frame (the esc peel below waits on the same lag).
  await harness.waitForGone("new.txt");

  // a.txt at that rev, DEFAULT (hints) view: the root commit added it, so
  // the whole file shows with added-line gutter bars, no hunk chrome.
  await harness.press("j"); // rows: sub/(0), a.txt(1), stay.txt(2)
  await harness.waitForText(`a.txt @ ${firstShort}`);
  const hintsView = await harness.waitForText("one");
  expect(hintsView).not.toContain("two"); // the second commit's edit
  expect(hintsView).not.toContain("@@"); // file view, not a hunk view
  expect(hintsView).toContain("▎"); // added-by-this-commit decoration

  // v twice: in-place, then the compact diff slice (hunk chrome visible).
  await harness.press("v", { ctrl: true });
  await harness.waitForText("v view diff", 150); // footer confirms in-place
  await harness.press("v", { ctrl: true });
  await harness.waitForText("@@ -0,0 +1 @@");

  // esc peels: back to hints → lens off (worktree explorer).
  await harness.press("ESCAPE");
  await harness.waitForGone("@@ -0,0 +1 @@");
  await harness.press("ESCAPE");
  await harness.waitForText(".? new.txt"); // worktree rows are back…
  await harness.waitForGone(`@ ${firstShort}`); // …and the pane catches up async
  expect(harness.screen()).not.toContain("Explorer @"); // the lens label is gone
});

test("a commit lens decorates exactly what the commit touched", async () => {
  const repo = seedHistoryRepo();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("new.txt");

  await harness.press("4");
  await harness.waitForText("second");
  await harness.press("u", { shift: true }); // HEAD commit: edited a.txt (+1), deleted sub/b.txt
  const lens = await harness.waitForText("   a.txt"); // tree row, loaded
  expect(lens).toContain("Explorer @ ");
  // a.txt decorated with the commit's own stats; sub/ gone from this tree.
  expect(lens).toContain("+1");
  expect(lens).not.toContain("▸  sub/");

  // The touched file's DEFAULT view renders the commit's edit in place…
  await harness.waitForText("a.txt @ "); // selection 0 = a.txt
  const touched = await harness.waitForText("two"); // the added line
  expect(touched).toContain("one"); // …inside the whole file
  // …while an UNTOUCHED file falls through to plain content.
  await harness.press("j"); // stay.txt
  await harness.waitForText("stay.txt @ ");
  await harness.waitForText("keep");
});

test("t on a branch browses its tree with divergence-from-HEAD decorations", async () => {
  const repo = seedHistoryRepo();
  repo.git("checkout -qb side");
  repo.write("a.txt", "one\ntwo\nside\n");
  repo.write("side-only.txt", "s\n");
  repo.git("add -A"); // swallows seed's untracked new.txt into side's commit
  repo.git('commit -qm "side work"');
  repo.git("checkout -q main");
  repo.write("marker.txt", "untracked on main\n"); // fresh data-loaded needle
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("marker.txt");

  await harness.press("3");
  // Select side by FILTER, never position: main and side commit within the
  // same second on a fast run, and the -committerdate tie makes which sorts
  // first nondeterministic (the recorded hazard — this exact line was the
  // session's phantom ~1-in-N full-suite flake before it was root-caused).
  await harness.press("/");
  await harness.type("side");
  await harness.press("RETURN");
  await harness.press("u", { shift: true });
  const lens = await harness.waitForText("side-only.txt"); // tree row, loaded
  expect(lens).toContain("Explorer @ side");
  expect(lens).toContain("+1"); // a.txt diverges from HEAD by one line

  // Content at the branch, no checkout.
  await harness.press(">"); // rows: side-only.txt? dirs none; a.txt, side-only.txt
  await harness.waitForText("@ side");
  const content = harness.screen();
  expect(content).toContain("side"); // branch content visible somewhere real
  expect(repo.git("branch --show-current").trim()).toBe("main"); // untouched
});

test("`/` inside a lens flattens the REV paths; deleting the lensed branch drops the lens", async () => {
  const repo = seedHistoryRepo();
  // A MERGED branch (an ancestor commit): plain delete succeeds, and its
  // tree still contains sub/b.txt (deleted later on main) for the filter.
  repo.git("branch doomed HEAD~1");
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("new.txt");

  await harness.press("3");
  await harness.waitForText("doomed");
  // Same-second commits make the -committerdate order a nondeterministic
  // tie: select the branch by FILTER, not by position.
  await harness.press("/");
  await harness.type("doomed");
  await harness.waitForText("1/1");
  await harness.press("RETURN"); // keep the filter; selection = doomed
  await harness.press("u", { shift: true });
  await harness.waitForText("▸  sub/"); // lens loaded: the OLD tree

  // Filter flattens to the REV's full paths.
  await harness.press("/");
  await harness.type("b.txt");
  const narrowed = await harness.waitForText("1/1");
  expect(narrowed).toContain("sub/b.txt"); // flat full path, not ▸ sub/
  await harness.press("ESCAPE"); // esc while editing clears the filter…
  // …and MUST be awaited via its observable: a key sent inside the parser's
  // escape-disambiguation window merges into an alt-chord and both vanish.
  await harness.waitForGone("/b.txt");

  // Delete the branch under the lens: the next refresh must DROP the lens
  // with a notice, not impersonate an empty repo under a stale title.
  await harness.press("3");
  await harness.waitForText("[3] Branches"); // kept filter still narrows to doomed
  await harness.press("d");
  await harness.waitForText("Delete branch");
  await harness.press("y");
  // The delete bumps a refresh; the lens effect finds the rev unresolvable
  // and unpins. Poll on the BEHAVIOR (the unpin notice races the delete
  // action's own notice for the footer, and "doomed" itself lingers in the
  // main pane's log title until content rebuilds).
  await harness.press("E");
  await harness.waitForText(".? new.txt", 150); // worktree rows: lens dropped
  await harness.waitForGone("Explorer @ doomed", 150);
});

test("t inside a branch log opens the lens on the cursored commit", async () => {
  const repo = seedHistoryRepo();
  const headShort = repo.git("rev-parse --short HEAD").trim();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("new.txt");

  await harness.press("3");
  await harness.waitForText("* main");
  await harness.press("RETURN"); // open the branch log
  await harness.waitForText("recent commits");
  await harness.press("u", { shift: true }); // cursor starts on the newest commit
  await harness.waitForText(`Explorer @ ${headShort}`);
});
