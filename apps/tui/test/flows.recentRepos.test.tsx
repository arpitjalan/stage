/**
 * TUI flow tests for the recent-repositories switcher (ctrl+r). Same harness
 * contract as the other flow files: real keys through the real parser, real
 * fixture repos, and the real state file — these claim their OWN
 * XDG_CONFIG_HOME (the harness skips its per-launch sandbox then) so a repo can
 * be recorded before boot and the file inspected afterwards.
 *
 * Row labels are full paths clipped to the modal's width, so assertions target
 * short seeded paths, the corpus's filter behavior, and the switch's OUTCOME —
 * never the pixels of a long temp path.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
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
function seedOtherRepo(subject: string): FixtureRepo {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  seedCommit(repo, "other.txt", "other\n", subject);
  extraRepos.push(repo);
  return repo;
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
