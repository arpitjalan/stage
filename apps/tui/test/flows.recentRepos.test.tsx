/**
 * TUI flow tests for the recent-repositories switcher (ctrl+r). Same harness
 * contract as the other flow files: real keys through the real parser, real
 * fixture repos, and the real state file — these claim their OWN
 * XDG_CONFIG_HOME (the harness skips its per-launch sandbox then) so a repo can
 * be recorded before boot and the file inspected afterwards.
 *
 * A row's path cell is a temp path clipped to the modal's width, so assertions
 * target the row's SHAPE (name · branch · path tail), the corpus's filter
 * behavior, and the switch's OUTCOME — never the pixels of a long temp path.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { flushStateWrites, readState, recordRecentRepo } from "../src/core/state";
import {
  claimTempConfigHome,
  createFixtureRepo,
  launchApp,
  seedBasicRepo,
  seedCommit,
  type AppHarness,
  type FixtureRepo,
} from "./harness";

let harness: AppHarness | null = null;
let restoreConfigHome: () => void = () => {};
let extraRepos: FixtureRepo[] = [];

beforeEach(() => {
  restoreConfigHome = claimTempConfigHome("stage-recent-");
});

afterEach(async () => {
  await harness?.dispose();
  harness = null;
  for (const repo of extraRepos) {
    repo.dispose();
  }
  extraRepos = [];
  restoreConfigHome();
});

/** A second real repository the session can be switched INTO; disposed by this
 *  file rather than the harness (which only owns the launched repo). */
function seedOtherRepo(subject: string, name?: string): FixtureRepo {
  const repo = createFixtureRepo(name);
  seedBasicRepo(repo);
  seedCommit(repo, "other.txt", "other\n", subject);
  extraRepos.push(repo);
  return repo;
}

/** Screen lines matching `pattern` — a picker row is ONE line, so its three
 *  cells are asserted together rather than as three loose screen substrings. */
function rowsMatching(pattern: RegExp): string[] {
  return (harness?.screen() ?? "").split("\n").filter((line) => pattern.test(line));
}

/** How many times `needle` is on screen — the input and a row carrying the
 *  same text are two occurrences, which is how a completion is told from a row. */
function occurrences(needle: string): number {
  return (harness?.screen() ?? "").split(needle).length - 1;
}

describe("recent repositories (ctrl+r)", () => {
  test("mounting a session records its root, most-recent first", async () => {
    await recordRecentRepo("/pretend/alpha");
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await flushStateWrites();
    expect((await readState()).recentRepos).toEqual([fs.realpathSync(repo.root), "/pretend/alpha"]);
  });

  test("the picker lists the other recorded repos and drops the current one", async () => {
    await recordRecentRepo("/pretend/alpha");
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("r", { ctrl: true });
    await harness.waitForText("Recent repositories");
    await harness.waitForText("/pretend/alpha");

    // The current root is filtered out of the CORPUS, not merely off screen:
    // querying its (unique) directory name finds nothing to offer.
    await harness.type(path.basename(repo.root));
    await harness.waitForText("no matches");
  });

  test("with nothing else recorded the key says so instead of opening a modal", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("r", { ctrl: true });
    await harness.waitForText("no other recent repositories");
    expect(harness.screen()).not.toContain("Recent repositories");
  });

  test("enter re-points the whole session at the picked repository", async () => {
    const other = seedOtherRepo("beta history");
    await recordRecentRepo(other.root);
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("r", { ctrl: true });
    await harness.waitForText("Recent repositories");
    await harness.press("RETURN"); // picker semantics: the highlighted row

    await harness.waitForText(`switched to ${path.basename(other.root)}`);
    await harness.waitForText("beta history"); // the NEW repo's log
    // The process cwd moves too ($EDITOR/custom-command inheritance — the UI
    // can look right while chdir silently regressed).
    expect(fs.realpathSync(process.cwd())).toBe(fs.realpathSync(other.root));

    // …and the repo you switched INTO becomes the most recent one: the single
    // recording effect keys on the live root, so it covers every re-root, not
    // just boot (a mount-only record would leave the list boot-repos-only).
    await flushStateWrites();
    expect((await readState()).recentRepos?.[0]).toBe(fs.realpathSync(other.root));
  });

  test("a path the corpus never had leaves enter inert — a picker cannot DWIM one", async () => {
    await recordRecentRepo("/pretend/alpha");
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    const cwdBefore = process.cwd();
    await harness.press("r", { ctrl: true });
    await harness.waitForText("Recent repositories");
    await harness.type("/pretend/zeta");
    await harness.waitForText("no matches");
    // The prompt-mode promise ("enter uses the typed text") would be a lie
    // here: this picker can only resolve a row it already lists.
    expect(harness.screen()).not.toContain("enter uses the typed text");

    await harness.press("RETURN");
    // Enter neither switches nor reports a failure — the modal simply stays.
    expect(harness.screen()).toContain("Recent repositories");
    expect(harness.screen()).not.toContain("no matching repository");
    expect(process.cwd()).toBe(cwdBefore); // no re-root happened
  });

  test("a live custom patch refuses the switch instead of dropping itself", async () => {
    await recordRecentRepo("/pretend/alpha");
    const repo = createFixtureRepo();
    seedCommit(repo, "a.txt", "one\ntwo\nthree\n", "base");
    seedCommit(repo, "a.txt", "one\nALPHA\ntwo\nthree\n", "target adds a line");
    seedCommit(repo, "b.txt", "unrelated\n", "tip");
    harness = await launchApp(repo);
    await harness.waitForText("target adds a line");

    // Build a patch (the flows.history recipe): commits panel → the target
    // commit → picker → whole file in → esc back out, patch alive.
    await harness.press("4");
    await harness.press("j");
    await harness.press("p", { ctrl: true });
    await harness.waitForText("Custom patch @");
    await harness.waitForText("toggle file");
    await harness.waitForText("a.txt");
    await harness.press(" ");
    await harness.waitForText("●", 300);
    await harness.press("ESCAPE");
    await harness.waitForGone("toggle file");
    await harness.waitForText("patch @");

    // The patch is in MEMORY only: a re-root remounts the whole App and would
    // discard it silently. (From the files panel — in the commits panel ctrl+r
    // is the cherry-pick reset, which the last test in this file pins.)
    await harness.press("1");
    await harness.press("r", { ctrl: true });
    await harness.waitForText("Recent repositories");
    await harness.press("RETURN");
    await harness.waitForText("custom patch active");
    await harness.waitForText("patch @"); // refused, still building
  }, 60000);

  test("a recorded repository whose directory is gone prunes itself, once", async () => {
    const gone = createFixtureRepo();
    seedBasicRepo(gone);
    const gonePath = fs.realpathSync(gone.root);
    await recordRecentRepo(gonePath);
    gone.dispose();
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("r", { ctrl: true });
    await harness.waitForText("Recent repositories");
    await harness.press("RETURN");
    await harness.waitForText("worktree moved or removed");

    await flushStateWrites();
    expect((await readState()).recentRepos).not.toContain(gonePath);
    // No switch happened: the session is still the repo it booted in.
    expect(harness.screen()).toContain("initial commit");

    // …and the picker now has nothing else to offer.
    await harness.press("r", { ctrl: true });
    await harness.waitForText("no other recent repositories");
  });

  test("in the commits panel ctrl+r stays the cherry-pick reset (lazygit's own scoping)", async () => {
    // The whole reason ctrl+r is safe here: lazygit registers openRecentRepos
    // globally and resetCherryPick on the commits controller, so the panel wins.
    await recordRecentRepo("/pretend/alpha");
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("4"); // commits panel
    await harness.type("C"); // copy HEAD into the cherry-pick buffer
    await harness.waitForText("1 copied");
    await harness.press("r", { ctrl: true });
    await harness.waitForGone("copied");
    expect(harness.screen()).not.toContain("Recent repositories");
  });
});

describe("recent repositories: columns and the Status entry point", () => {
  test("a row is name · branch · path, and the path keeps its TAIL when it is too long", async () => {
    const other = seedOtherRepo("beta history", "alpha");
    await recordRecentRepo(other.root);
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("r", { ctrl: true });
    await harness.waitForText("Recent repositories");
    // One line carries all three cells: the name, the branch read off .git
    // (no spawn), and a path whose visible end is still the repo directory —
    // the bug this arc fixes was a right-clip that ate exactly that.
    expect(rowsMatching(/alpha +main +\S*\/alpha/)).toHaveLength(1);
  });

  test("the filter matches name and path, never the branch column", async () => {
    // Long enough that no temp path can fuzzily contain it in order.
    const other = seedOtherRepo("beta history", "alpha");
    other.git("checkout -q -b wibblewobble");
    await recordRecentRepo(other.root);
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("r", { ctrl: true });
    await harness.waitForText("wibblewobble"); // shown as a column…
    await harness.type("wibblewobble");
    await harness.waitForText("no matches"); // …but not matched: a shared
    // branch name would select every row, which narrows nothing.

    for (let index = 0; index < "wibblewobble".length; index += 1) {
      await harness.press("BACKSPACE");
    }
    await harness.type("alpha");
    await harness.waitForGone("no matches");
    expect(rowsMatching(/alpha +wibblewobble +\S*\/alpha/)).toHaveLength(1);
  });

  test("two repos sharing a basename are both listed and told apart by their paths", async () => {
    const first = seedOtherRepo("first history", "repo");
    const second = seedOtherRepo("second history", "repo");
    await recordRecentRepo(first.root);
    await recordRecentRepo(second.root);
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("r", { ctrl: true });
    await harness.waitForText("Recent repositories");
    // Neither row is swallowed by the other (the filter ranks ROWS, not their
    // filter texts — two identical texts would collide in a map).
    expect(rowsMatching(/repo +main +\S*\/repo/)).toHaveLength(2);
    // And the visible path tells them apart: the parent directory survives.
    const screen = harness.screen();
    expect(screen).toContain(`${path.basename(path.dirname(first.root))}/repo`);
    expect(screen).toContain(`${path.basename(path.dirname(second.root))}/repo`);
  });

  test("enter on the Status panel opens the picker instead of focusing the diff", async () => {
    await recordRecentRepo("/pretend/alpha");
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("1"); // status panel
    await harness.press("RETURN");
    await harness.waitForText("Recent repositories");

    // The shadowing guard: enter here must NOT have fallen through to
    // list.open ("focus diff"). If it had, focus would now be the main pane
    // and the status context would be off the chain — so a second enter,
    // after closing the picker, would open nothing.
    await harness.press("ESCAPE");
    await harness.waitForGone("Recent repositories");
    await harness.press("RETURN");
    await harness.waitForText("Recent repositories");
  });

  test("ctrl+r and status-enter open the same picker", async () => {
    const other = seedOtherRepo("beta history", "alpha");
    await recordRecentRepo(other.root);
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("r", { ctrl: true });
    await harness.waitForText("Recent repositories");
    const viaChord = rowsMatching(/alpha +main +\S*\/alpha/);
    await harness.press("ESCAPE");
    await harness.waitForGone("Recent repositories");

    await harness.press("1");
    await harness.press("RETURN");
    await harness.waitForText("Recent repositories");
    expect(rowsMatching(/alpha +main +\S*\/alpha/)).toEqual(viaChord);
  });

  // A recorded root need not exist — the picker only reads it — so these use
  // synthetic paths of a KNOWN length. A fixture's temp path is as long as the
  // host's tmpdir makes it (49 cells here, 5 under TMPDIR=/tmp), which is not a
  // width any assertion about truncation can rest on.
  test("an over-long path is clipped from the LEFT, marked, and keeps its basename", async () => {
    await recordRecentRepo("/pretend/zzzhead/aaaaaaaa/bbbbbbbb/cccccccc/dddddddd/eeeeeeee/alpha");
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("r", { ctrl: true });
    await harness.waitForText("Recent repositories");
    // The cut is marked at the START and the tail survives: name, two-cell
    // gap, ellipsis, …, and the directory the row is actually about.
    expect(rowsMatching(/alpha {2}…\S*\/alpha/)).toHaveLength(1);
    // What was dropped is the HEAD — a right-clip would have kept it and eaten
    // the basename instead, which is the whole bug this column shape fixes.
    expect(harness.screen()).not.toContain("zzzhead");
  });

  test("a corpus with no readable branch keeps its gap-free two-column look", async () => {
    // Nothing lives at /pretend, so the branch column is empty in every row:
    // it collapses to nothing rather than padding an empty cell into a gap.
    await recordRecentRepo("/pretend/alpha");
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("r", { ctrl: true });
    await harness.waitForText("Recent repositories");
    expect(rowsMatching(/alpha {2}\/pretend\/alpha/)).toHaveLength(1);
  });

  test("the columns are sized from the whole corpus, so narrowing does not shift them", async () => {
    await recordRecentRepo("/pretend/aaaaaaaaaaaaaaaaaa"); // an 18-cell name
    await recordRecentRepo("/pretend/zz");
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("r", { ctrl: true });
    await harness.waitForText("Recent repositories");
    // zz's path sits at the WIDE name column's edge (16 pad + 2 gap).
    expect(rowsMatching(/zz {18}\/pretend\/zz/)).toHaveLength(1);

    // Typing drops the long-named row from the list; the surviving row must
    // not slide 16 cells left under the eye mid-keystroke.
    await harness.type("zz");
    await harness.waitForGone("aaaaaaaaaaaaaaaaaa");
    expect(harness.screen()).not.toContain("no matches");
    expect(rowsMatching(/zz {18}\/pretend\/zz/)).toHaveLength(1);
  });

  test("tab completes the path cell — the text the row's own filter matches", async () => {
    // The only case where the completion and the submitted value differ: under
    // $HOME the path column is ~-collapsed, and the filter text carries THAT.
    const collapsed = "~/pretend/hometown";
    await recordRecentRepo(path.join(os.homedir(), "pretend", "hometown"));
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("r", { ctrl: true });
    await harness.waitForText(collapsed);
    expect(occurrences(collapsed)).toBe(1); // the row, nothing typed yet

    await harness.press("TAB");
    // Now in the input as well as the row. Completing the absolute value
    // instead would put text the row's filter cannot match into the input —
    // tab would empty the very list it completed from.
    await harness.waitUntil(() => occurrences(collapsed) === 2, "tab completion in the input");
    expect(harness.screen()).not.toContain("no matches");
  });

  test("with nothing to switch to, enter on Status gives the key back to the diff", async () => {
    // The shadow is only justified while the picker can open: on a first run
    // Enter must still be the focus-diff gesture it has always been, not a key
    // that spends itself on a notice.
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("1"); // status panel
    await harness.waitForText("focus diff"); // the list footer: still a panel
    await harness.press("RETURN");
    await harness.waitForGone("focus diff"); // …and now the main pane owns focus
    expect(harness.screen()).not.toContain("no other recent repositories");
  });
});
