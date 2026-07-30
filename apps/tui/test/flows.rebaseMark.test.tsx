/**
 * TUI flow tests for the rebase-base mark (B) and the branches r menu's marked
 * form. Same harness contract as the other flow files: real keys through the
 * real parser, assertions on the captured frame (the banner/✓ text — their
 * COLOR is PTY territory a char frame can't see) AND on git's actual state.
 *
 * The mark is set in the COMMITS panel (B), read by the BRANCHES panel's r
 * menu; the tests drive both, then verify the `rebase --onto` landed as an
 * exclusive-boundary transplant of the range above the mark.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  createFixtureRepo,
  launchApp,
  seedBasicRepo,
  seedCommit,
  type AppHarness,
} from "./harness";

let harness: AppHarness | null = null;

afterEach(async () => {
  await harness?.dispose();
  harness = null;
});

/** feature branched off main with three ahead-commits: rows (newest first)
 *  feature three · feature two · feature one · initial commit. `advanceMain`
 *  adds a "main advance" commit on main so the rebase target is ahead. */
function seedFeatureAhead(options: { advanceMain: boolean }) {
  const repo = createFixtureRepo();
  seedBasicRepo(repo); // "initial commit"
  repo.git("checkout -qb feature");
  seedCommit(repo, "one.txt", "1\n", "feature one");
  seedCommit(repo, "two.txt", "2\n", "feature two");
  seedCommit(repo, "three.txt", "3\n", "feature three");
  if (options.advanceMain) {
    repo.git("checkout -q main");
    seedCommit(repo, "main.txt", "m\n", "main advance");
    repo.git("checkout -q feature");
  }
  return repo;
}

/** Select `branch`'s row in the branches panel (its preview title confirms the
 *  cursor landed) — the flows.branches idiom. */
async function selectBranch(app: AppHarness, branch: string) {
  const title = `${branch} — recent commits`;
  await app.press("3");
  await app.press("<");
  for (let presses = 0; presses < 4; presses += 1) {
    try {
      await app.waitForText(title, 20);
      break;
    } catch {
      await app.press("j");
    }
  }
  await app.waitForText(title, 200);
}

describe("rebase-base mark (B)", () => {
  test("B marks a commit (banner + ✓ rows); B again clears it", async () => {
    harness = await launchApp(seedFeatureAhead({ advanceMain: false }));
    await harness.waitForText("feature three");

    await harness.press("4"); // commits panel
    await harness.press("j"); // row 1: feature two
    await harness.type("B"); // mark feature two
    // Its subject becomes the banner; the row above (feature three) is ✓-flagged.
    await harness.waitForText("rebase from here");
    expect(harness.screen()).toContain("✓");
    // The tab title carries the mode when the row scrolls out (↑ echoes it).
    expect(harness.screen()).toContain("↑ ");

    await harness.type("B"); // toggle the same commit off
    await harness.waitForGone("rebase from here");
  });

  test("B on HEAD is refused — an empty range would reset, not rebase", async () => {
    harness = await launchApp(seedFeatureAhead({ advanceMain: false }));
    await harness.waitForText("feature three");

    await harness.press("4"); // row 0 (HEAD, feature three) is selected
    await harness.type("B");
    await harness.waitForText("nothing above HEAD to rebase");
    expect(harness.screen()).not.toContain("rebase from here");
  });

  test("a marked rebase transplants exactly the range above the mark onto the target", async () => {
    const repo = seedFeatureAhead({ advanceMain: true });
    harness = await launchApp(repo);
    await harness.waitForText("feature three");

    await harness.press("4");
    await harness.press("j");
    await harness.press("j"); // row 2: feature one (oldest ahead, exclusive base)
    await harness.type("B");
    await harness.waitForText("rebase from here");

    await selectBranch(harness, "main");
    await harness.press("r");
    await harness.waitForText("Rebase feature from"); // marked title form
    await harness.press("RETURN"); // item 0: simple --onto rebase
    // The notice carries the count of commits ABOVE the mark (feature two/three).
    await harness.waitForText("rebased 2 commits above");
    await harness.waitForText("onto main");

    // feature two/three replay onto main's advance; feature one (the mark) and
    // everything below it are left behind — the exclusive boundary.
    expect(repo.git("log --format=%s feature").trim().split("\n")).toEqual([
      "feature three",
      "feature two",
      "main advance",
      "initial commit",
    ]);
    expect(repo.git("log --format=%s feature")).not.toContain("feature one");
    // The mark cleared on the clean landing — no banner remains.
    await harness.press("4");
    expect(harness.screen()).not.toContain("rebase from here");
  });

  test("a marked rebase onto an ANCESTOR runs (the no-op guard is skipped)", async () => {
    // main is unadvanced, so it is an ancestor of feature: an UNMARKED rebase
    // would no-op ("already up to date"). The mark makes it the headline case.
    const repo = seedFeatureAhead({ advanceMain: false });
    harness = await launchApp(repo);
    await harness.waitForText("feature three");

    await harness.press("4");
    await harness.press("j");
    await harness.press("j"); // feature one
    await harness.type("B");
    await harness.waitForText("rebase from here");

    await selectBranch(harness, "main");
    await harness.press("r");
    await harness.waitForText("Rebase feature from");
    await harness.press("RETURN");
    await harness.waitForText("rebased 2 commits above");
    // It ran — NOT the no-op path.
    expect(harness.screen()).not.toContain("already up to date");
    // feature one dropped; two/three sit directly on the initial commit.
    expect(repo.git("log --format=%s feature").trim().split("\n")).toEqual([
      "feature three",
      "feature two",
      "initial commit",
    ]);
  });

  test("a mark that has become HEAD (empty range) is refused, not reset onto the target", async () => {
    // B guards the mark==HEAD case at mark-time, but the range above a mark can
    // be reset away AFTER marking, leaving mark==HEAD. An empty `--onto` range
    // makes git RESET the branch pointer onto the target (dropping the tip) —
    // the simple marked path must refuse it just as the interactive path does.
    const repo = seedFeatureAhead({ advanceMain: true });
    harness = await launchApp(repo);
    await harness.waitForText("feature three");

    await harness.press("4");
    await harness.press("j"); // row 1: feature two
    await harness.type("B");
    await harness.waitForText("rebase from here");

    // Drop feature three so HEAD == feature two == the mark (still an ancestor
    // of HEAD, so the menu opens MARKED — the mark is not stale).
    repo.git("reset --hard HEAD~1");

    await selectBranch(harness, "main");
    await harness.press("r");
    await harness.waitForText("Rebase feature from"); // marked form
    await harness.press("RETURN"); // item 0: simple --onto rebase, empty range
    await harness.waitForText("nothing above");
    await harness.waitForText("to rebase");

    // The branch was NOT reset onto main — main advance is absent, the tip is
    // still feature two.
    expect(repo.git("log --format=%s feature").trim().split("\n")).toEqual([
      "feature two",
      "feature one",
      "initial commit",
    ]);
    expect(repo.git("log --format=%s feature")).not.toContain("main advance");
  });

  test("a conflicting marked rebase pauses and KEEPS the mark for the retry", async () => {
    // The mark is feature one; the range above it (feature readme) rewrites
    // README.md, which main also rewrote — so the --onto replay conflicts.
    // Design 3d: the mark survives a conflict (landed stays false → reset is
    // skipped) so the user can resolve/continue or abort and retry, not re-mark.
    const repo = createFixtureRepo();
    seedBasicRepo(repo); // "initial commit" (has README.md)
    repo.git("checkout -qb feature");
    seedCommit(repo, "one.txt", "1\n", "feature one"); // the mark (exclusive base)
    repo.write("README.md", "# fixture FEATURE\n");
    repo.git('commit -qam "feature readme"'); // the range above — conflicts
    repo.git("checkout -q main");
    repo.write("README.md", "# fixture MAIN\n");
    repo.git('commit -qam "main readme"');
    repo.git("checkout -q feature");
    harness = await launchApp(repo);
    await harness.waitForText("feature readme");

    await harness.press("4");
    await harness.press("j"); // row 1: feature one
    await harness.type("B");
    await harness.waitForText("rebase from here");

    await selectBranch(harness, "main");
    await harness.press("r");
    await harness.waitForText("Rebase feature from");
    await harness.press("RETURN"); // simple --onto rebase → conflicts
    await harness.waitForText("conflict — resolve files");
    await harness.waitForText("REBASING");

    // Abort back to the original tip; the marked commit is still on the branch.
    await harness.press("m");
    await harness.waitForText("rebasing options");
    await harness.press("a");
    await harness.waitForText("Abort rebasing?");
    await harness.press("y");
    await harness.waitForText("aborted rebasing");
    await harness.waitForGone("REBASING");

    // The mark was NOT cleared by the failed rebase — the banner still stands.
    await harness.press("4");
    expect(harness.screen()).toContain("rebase from here");
  });

  test("esc peels the mark — after a committed / filter, not before it", async () => {
    harness = await launchApp(seedFeatureAhead({ advanceMain: false }));
    await harness.waitForText("feature three");

    await harness.press("4");
    await harness.press("j"); // feature two
    await harness.type("B");
    await harness.waitForText("rebase from here");

    // Narrow to the ahead-commits with a committed / filter (keeps the marked
    // row visible; drops "initial commit").
    await harness.press("/");
    await harness.waitForText("enter apply");
    await harness.type("feature");
    await harness.press("RETURN");
    await harness.waitForGone("initial commit");
    expect(harness.screen()).toContain("rebase from here"); // mark survives the filter

    // First esc peels the filter (the more-recently-armed layer); the mark stays.
    await harness.press("ESCAPE");
    await harness.waitForText("initial commit");
    expect(harness.screen()).toContain("rebase from here");

    // Second esc peels the mark itself.
    await harness.press("ESCAPE");
    await harness.waitForGone("rebase from here");
  });

  test("the marked interactive item opens the plan editor over exactly mark..HEAD", async () => {
    const repo = seedFeatureAhead({ advanceMain: true });
    harness = await launchApp(repo);
    await harness.waitForText("feature three");

    await harness.press("4");
    await harness.press("j");
    await harness.press("j"); // feature one (exclusive base)
    await harness.type("B");
    await harness.waitForText("rebase from here");

    await selectBranch(harness, "main");
    await harness.press("r");
    await harness.waitForText("Rebase feature from");
    await harness.press("j"); // → interactive rebase
    await harness.press("RETURN");
    // The plan spans mark..HEAD exactly: feature two/three, not the marked
    // feature one, and nothing from main. The title names the TARGET and the
    // mark — never the raw "--onto" flag baseArgs starts with.
    await harness.waitForText("Rebase plan: 2 commits onto main from");
    expect(harness.screen()).not.toContain("onto --onto");
    await harness.waitForText("feature three");
    await harness.waitForText("feature two");
    expect(harness.screen()).not.toContain("feature one");
    expect(harness.screen()).not.toContain("main advance");
  });

  test("a stale mark (rewritten away) clears with a notice; the menu opens unmarked", async () => {
    const repo = seedFeatureAhead({ advanceMain: true });
    // A local, not the module `harness`: bun cannot cancel a promise, so a
    // timed-out body keeps running past afterEach and would dereference the
    // nulled module variable, turning one timeout into a second, unrelated
    // "null is not an object" error attributed between tests.
    const app = await launchApp(repo);
    harness = app;
    await app.waitForText("feature three");

    await app.press("4");
    await app.press("j"); // feature two
    await app.type("B");
    await app.waitForText("rebase from here");

    // Rewrite the marked commit off the branch (drop feature two/three): its sha
    // is no longer an ancestor of HEAD.
    repo.git("reset --hard HEAD~2"); // feature now tips at feature one

    // The mark only reads as STALE once the app has reloaded the commit list.
    // Force a full refresh rather than racing fs.watch's debounce — losing that
    // race means `r` still sees a live mark, no notice is ever emitted, and the
    // wait below hangs to the test timeout (the flake this replaced). Refresh is
    // R (shift+r) and the branches panel shadows it with rename, so it is sent
    // from the files panel; selectBranch moves to branches afterwards anyway.
    await app.press("2");
    await app.press("R");
    await app.waitForGone("feature three");

    await selectBranch(app, "main");
    await app.press("r");
    await app.waitForText("marked commit is gone from this branch — mark cleared");
    // The menu opened in the UNMARKED form (onto, not from).
    await app.waitForText("Rebase feature onto main");
    expect(app.screen()).not.toContain("Rebase feature from");
  });
});
