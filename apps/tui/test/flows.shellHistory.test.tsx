/**
 * TUI flow tests for the `:` shell-command prompt's history (lazygit's
 * shell_command_action.go). Like flows.recentRepos, these claim their OWN
 * XDG_CONFIG_HOME so a command can be recorded before boot and the real
 * state file inspected afterwards.
 *
 * Every assertion is behavioural — a file the command created, a row on the
 * screen, the state file — never a footer hint, which any notice overwrites.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { flushStateWrites, readState, recordShellCommand, statePath } from "../src/core/state";
import {
  claimTempConfigHome,
  createFixtureRepo,
  launchApp,
  seedBasicRepo,
  type AppHarness,
} from "./harness";

let harness: AppHarness | null = null;
let restoreConfigHome: () => void = () => {};

beforeEach(() => {
  restoreConfigHome = claimTempConfigHome("stage-shellhist-");
});

afterEach(async () => {
  await harness?.dispose();
  harness = null;
  restoreConfigHome();
});

/** The command's own effect is the only honest proof it ran: the terminal
 *  handover is a blocking spawnSync whose output never reaches the frame. */
function ranMarker(repo: { root: string }, name: string): boolean {
  return fs.existsSync(path.join(repo.root, name));
}

describe("shell command history (:)", () => {
  test(": offers a previously recorded command, and tab + enter re-runs it", async () => {
    await recordShellCommand("touch alpha.txt");
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.type(":");
    await harness.waitForText("Shell command");
    await harness.waitForText("touch alpha.txt"); // the corpus, unfiltered

    // Recall is "narrow, then take the row": tab writes it into the input, so
    // what runs is what the prompt is showing.
    await harness.type("alpha");
    await harness.press("TAB");
    await harness.press("RETURN");
    await harness.waitForText("command finished");
    expect(ranMarker(repo, "alpha.txt")).toBe(true);
  });

  test("enter runs the TYPED command even when an old one matches it", async () => {
    // The typed text is a strict prefix of the stored entry — a hit in
    // rankTypeahead's top tier, and exactly the shape (`git push` under a
    // stored `git push --force`) that must not be substituted.
    await recordShellCommand("touch old-entry.txt && touch danger.txt");
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.type(":");
    await harness.waitForText("touch old-entry.txt && touch danger.txt");
    await harness.type("touch old-entry.txt");
    await harness.press("RETURN");
    await harness.waitForText("command finished");
    expect(ranMarker(repo, "old-entry.txt")).toBe(true);
    expect(ranMarker(repo, "danger.txt")).toBe(false); // the history entry did NOT run

    await flushStateWrites();
    expect((await readState()).shellHistory).toEqual([
      "touch old-entry.txt",
      "touch old-entry.txt && touch danger.txt",
    ]);
  });

  test("the keys behind : reach the prompt, not the global keymap", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("dirty.txt", "untracked\n");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    // One stdin chunk: `:` and everything after it are dispatched before any
    // promise the handler starts can resolve, so the modal has to open in the
    // SAME tick — otherwise the keys behind it run global bindings (`a` stages
    // everything, `d` opens the discard prompt, `q` quits).
    await harness.type(":ad");
    await harness.waitForText("Shell command");
    expect(repo.git("status --porcelain")).toContain("?? dirty.txt"); // never staged
    expect(harness.screen()).not.toContain("staged all changes");
    expect(harness.screen()).not.toContain("Discard"); // no confirm behind the prompt

    // …and the prompt is a live prompt, not a wedged one.
    await harness.type("touch chunk.txt");
    await harness.press("RETURN");
    await harness.waitForText("command finished");
    expect(ranMarker(repo, "chunk.txt")).toBe(true);
  });

  test("the entry is on disk BEFORE the command runs", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    // The command reads the state file itself, so the copy it leaves behind is
    // proof of what was written before the (loop-blocking) run began — a
    // signal arriving mid-run has nothing left to lose.
    const command = `cat "${statePath()}" > proof.json`;
    await harness.type(":");
    await harness.waitForText("Shell command");
    await harness.type(command);
    await harness.press("RETURN");
    await harness.waitForText("command finished");

    const proof = JSON.parse(fs.readFileSync(path.join(repo.root, "proof.json"), "utf8")) as {
      shellHistory?: string[];
    };
    expect(proof.shellHistory).toEqual([command]);
  });

  test("a command that FAILS is still recorded", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.type(":");
    await harness.waitForText("Shell command");
    await harness.type("exit 3");
    await harness.press("RETURN");
    await harness.waitForText("command exited 3");

    // Recorded before the run, so the one you most want to recall and fix is
    // there — no flush needed, the write lands before the command does.
    expect((await readState()).shellHistory).toEqual(["exit 3"]);
  });

  test("a command the history never had still runs, and is remembered", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.type(":");
    await harness.waitForText("Shell command");
    await harness.type("touch beta.txt");
    await harness.waitForText("no matches"); // the no-hit literal path
    await harness.press("RETURN");
    await harness.waitForText("command finished");
    expect(ranMarker(repo, "beta.txt")).toBe(true);

    await flushStateWrites();
    expect((await readState()).shellHistory).toEqual(["touch beta.txt"]);
  });

  test("a leading space runs the command but keeps it out of the history", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.type(":");
    await harness.waitForText("Shell command");
    await harness.type(" touch gamma.txt"); // the shell's own ignorespace
    await harness.press("RETURN");
    await harness.waitForText("command finished");
    expect(ranMarker(repo, "gamma.txt")).toBe(true);

    await flushStateWrites();
    expect((await readState()).shellHistory).toBeUndefined();
    // …and the next prompt has nothing to offer, which is the user-visible
    // half: a trimming modal would have recorded it and shown it here.
    await harness.type(":");
    await harness.waitForText("Shell command");
    expect(harness.screen()).not.toContain("touch gamma.txt");
  });

  test("a leading space is still private when the history already has matches", async () => {
    // The empty-corpus case above only exercises the no-hit path. Here the
    // typed text MATCHES a stored entry, which is where a substituting submit
    // would run — and re-record — the old command instead of the private one.
    await recordShellCommand("touch delta.txt && touch old-secret.txt");
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.type(":");
    await harness.waitForText("Shell command");
    await harness.type(" touch delta.txt");
    await harness.press("RETURN");
    await harness.waitForText("command finished");
    expect(ranMarker(repo, "delta.txt")).toBe(true);
    expect(ranMarker(repo, "old-secret.txt")).toBe(false);

    await flushStateWrites();
    // Unchanged: nothing recorded, and the old entry not re-promoted.
    expect((await readState()).shellHistory).toEqual(["touch delta.txt && touch old-secret.txt"]);
  });

  test("ctrl+d forgets the highlighted entry without closing the prompt", async () => {
    await recordShellCommand("touch keep.txt");
    await recordShellCommand("echo hunter2");
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.type(":");
    await harness.waitForText("echo hunter2"); // most recent, so highlighted
    await harness.waitForText("touch keep.txt");

    await harness.press("d", { ctrl: true });
    await harness.waitForGone("echo hunter2");
    // The modal is still up with its neighbour intact — the delete re-filters
    // the list, it does not dismiss the prompt.
    expect(harness.screen()).toContain("Shell command");
    expect(harness.screen()).toContain("touch keep.txt");

    await flushStateWrites();
    expect((await readState()).shellHistory).toEqual(["touch keep.txt"]);

    // Gone from the corpus on the next open, not merely from this render.
    await harness.press("ESCAPE");
    await harness.waitForGone("Shell command");
    await harness.type(":");
    await harness.waitForText("touch keep.txt");
    expect(harness.screen()).not.toContain("echo hunter2");
  });

  test("ctrl+d forgets the entry the query narrowed to, not the top of the corpus", async () => {
    await recordShellCommand("touch keep.txt");
    await recordShellCommand("echo hunter2");
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.type(":");
    await harness.waitForText("Shell command");
    await harness.type("keep"); // narrows past the most-recent row
    await harness.waitForGone("echo hunter2");
    await harness.press("d", { ctrl: true });

    await flushStateWrites();
    expect((await readState()).shellHistory).toEqual(["echo hunter2"]);
    // The typed query survives the delete: the modal did not remount.
    expect(harness.screen()).toContain("no matches");
  });

  test("the forget hint is absent from a typeahead that cannot delete", async () => {
    await recordShellCommand("touch alpha.txt");
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.type(":");
    await harness.waitForText("Shell command");
    expect(harness.screen()).toContain("ctrl+d forget this suggestion");
    // …and not once the query has narrowed the corpus away: ctrl+d has no row
    // left to forget there either.
    await harness.type("zzz");
    await harness.waitForText("no matches");
    expect(harness.screen()).not.toContain("ctrl+d forget this suggestion");
    await harness.press("ESCAPE");
    await harness.waitForGone("Shell command");

    // The branch-checkout prompt is the same component with no onDelete: it
    // must not advertise a key that would do nothing there.
    await harness.press("3");
    await harness.press("c");
    await harness.waitForText("Checkout");
    expect(harness.screen()).not.toContain("ctrl+d forget this suggestion");
  });

  test("the forget hint is absent on a first-ever, empty history", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    // Nothing recorded: ctrl+d would do nothing, so the prompt must not claim
    // it (the same rule the footer follows).
    await harness.type(":");
    await harness.waitForText("Shell command");
    expect(harness.screen()).not.toContain("ctrl+d forget this suggestion");
  });
});
