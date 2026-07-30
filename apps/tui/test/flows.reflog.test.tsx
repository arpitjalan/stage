/**
 * TUI flow tests for the reflog VIEW (the commits slot's second tab): tab
 * cycling, the full commit-diff main pane, and the full lazygit-parity action
 * set (checkout, reset, cherry-pick, new branch, browse tree). Same harness
 * contract as the other flow files: real keys in, real frames + git out.
 *
 * Recorded hazards observed here: reflog rows are append-ordered (not sorted
 * by committerdate), so same-second ties never reorder them — but the verbs
 * still SELECT BY FILTER, both to prove the narrowed-list wiring and to name
 * the exact entry. A filter is committed with RETURN before any panel key so
 * the printable keys land in the panel, not the `/` input.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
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

describe("reflog tab", () => {
  test("] switches the commits slot to the Reflog tab; [ returns; jump 4 lands on it", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "b.txt", "b\n", "add b");
    harness = await launchApp(repo);
    await harness.waitForText("add b");

    await harness.press("4"); // commits slot
    await harness.press("]"); // → reflog tab
    // The top entry's commit-diff main pane is the switch's observable.
    await harness.waitForText("reflog:");

    await harness.press("["); // back to commits
    await harness.waitForGone("reflog:");

    // Jump digit 4 addresses the SLOT and lands on whichever tab is active:
    // re-activate reflog, leave to another panel, then jump back.
    await harness.press("]"); // reflog is the active tab again
    await harness.waitForText("reflog:");
    await harness.press("2"); // leave to files
    await harness.waitForGone("reflog:");
    await harness.press("4");
    await harness.waitForText("reflog:");
  });

  test("selecting a reflog entry renders the commit's full diff", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "b.txt", "b\n", "add b");
    harness = await launchApp(repo);
    await harness.waitForText("add b");

    await harness.press("4");
    await harness.press("]");
    // Top entry is "add b" — the commit-diff pane titles it and shows b.txt.
    await harness.waitForText("reflog:");
    await harness.waitForText("b.txt");
  });

  test("space checks the reflog entry out, detaching HEAD (git state)", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const initial = repo.git("rev-parse HEAD").trim();
    seedCommit(repo, "b.txt", "b\n", "add b");
    harness = await launchApp(repo);
    await harness.waitForText("add b");

    await harness.press("4");
    await harness.press("]");
    await harness.waitForText("reflog:");
    // Narrow to the initial-commit entry (by filter, never by row position).
    await harness.press("/");
    await harness.type("initial");
    await harness.press("RETURN");
    await harness.waitForText("commit (initial)"); // the narrowed entry's title

    await harness.press(" ");
    await harness.waitForText("Checkout commit?");
    await harness.press("y");
    await harness.waitForText("detached at");

    expect(repo.git("status -sb")).toContain("HEAD (no branch)");
    expect(repo.git("rev-parse HEAD").trim()).toBe(initial);
  });

  test("g resets (soft) onto the reflog entry — HEAD moves, changes staged", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const initial = repo.git("rev-parse HEAD").trim();
    seedCommit(repo, "b.txt", "b\n", "add b");
    harness = await launchApp(repo);
    await harness.waitForText("add b");

    await harness.press("4");
    await harness.press("]");
    await harness.waitForText("reflog:");
    await harness.press("/");
    await harness.type("initial");
    await harness.press("RETURN");
    await harness.waitForText("commit (initial)");

    await harness.press("g");
    const frame = await harness.waitForText("Reset");
    expect(frame).toContain("keep changes staged");
    await harness.press("RETURN"); // soft (index 0)
    await harness.waitForText("reset (soft)"); // sync point — then assert git

    expect(repo.git("rev-parse HEAD").trim()).toBe(initial);
    expect(repo.git("diff --cached --name-only").trim()).toBe("b.txt");
  });

  test("c cherry-picks the NARROWED reflog entry onto the branch (git state)", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "b.txt", "b\n", "add b");
    // Move main back so "add b" survives only in the reflog — the entry to pick.
    repo.git("reset --hard HEAD~1");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.press("]");
    await harness.waitForText("reflog:");
    // Filter to the "add b" COMMIT entry (its %gs is "commit: add b"); the
    // action must operate on this narrowed selection.
    await harness.press("/");
    await harness.type("add b");
    await harness.press("RETURN");
    await harness.waitForText("commit: add b");

    await harness.press("c");
    const confirm = await harness.waitForText("Cherry-pick commit?");
    // The confirm quotes the COMMIT's subject (%s = "add b"), NOT the reflog
    // message (%gs = "commit: add b") the row displays — reflogRowAsCommit must
    // forward row.subject. A leading quote before "add b" is present only in
    // the subject form (`"add b"`); the message form reads `"commit: add b"`.
    expect(confirm).toContain('"add b"');
    await harness.press("y");
    await harness.waitForText("cherry-picked");

    expect(repo.git("log -1 --format=%s").trim()).toBe("add b");
    expect(fs.existsSync(path.join(repo.root, "b.txt"))).toBe(true);
  });

  test("n creates a branch at the reflog entry (git state)", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const initial = repo.git("rev-parse HEAD").trim();
    seedCommit(repo, "b.txt", "b\n", "add b");
    harness = await launchApp(repo);
    await harness.waitForText("add b");

    await harness.press("4");
    await harness.press("]");
    await harness.waitForText("reflog:");
    await harness.press("/");
    await harness.type("initial");
    await harness.press("RETURN");
    await harness.waitForText("commit (initial)");

    await harness.press("n");
    await harness.waitForText("New branch off");
    await harness.type("from-reflog");
    await harness.press("RETURN");
    await harness.waitForText("switched to new branch from-reflog");

    expect(repo.git("rev-parse from-reflog").trim()).toBe(initial);
    expect(repo.git("branch --show-current").trim()).toBe("from-reflog");
  });

  test("b opens the revision lens on the reflog entry", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "b.txt", "b\n", "add b");
    harness = await launchApp(repo);
    await harness.waitForText("add b");

    await harness.press("4");
    await harness.press("]");
    await harness.waitForText("reflog:");
    await harness.press("u", { shift: true });
    await harness.waitForText("Explorer @");
    // SETTLE before ending: the lens loader chains a second git call after
    // its first awaits, so a test ending here can leave that call to spawn
    // into the torn-down fixture (unhandled ENOENT in the shared process).
    // Waiting for the lens's rows proves the chain completed.
    await harness.waitForText("b.txt");
  });

  test("the checkout confirm quotes the commit's subject (%s), not the reflog message (%gs)", async () => {
    // reflogRowAsCommit forwards row.subject into the confirm; the top entry's
    // %gs is "commit: add b" while its %s is "add b". The confirm must read
    // `"add b"` (leading quote) — a regression forwarding %gs would render
    // `"commit: add b"`, which lacks that leading-quote substring.
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "b.txt", "b\n", "add b");
    harness = await launchApp(repo);
    await harness.waitForText("add b");

    await harness.press("4");
    await harness.press("]");
    await harness.waitForText("reflog:"); // top entry = the "add b" commit
    await harness.press(" ");
    const confirm = await harness.waitForText("Checkout commit?");
    // `"add b"` (with a leading quote) appears ONLY in the confirm body; the
    // reflog view's `commit: add b` header/row carries no leading quote, so a
    // regression forwarding %gs (`Detach HEAD at … "commit: add b".`) fails this.
    expect(confirm).toContain('"add b"');
    // SETTLE before ending: a test that stops with the confirm open leaves its
    // pending act() to starve a later test in the shared process. Confirming
    // and waiting for the notice is a fully-drained ending (the space test's).
    await harness.press("y");
    await harness.waitForText("detached at");
  });

  test("W marks a reflog entry; another entry renders the two-ref diff by full sha", async () => {
    // Diffing mode wires the reflog case of diffTerminalsForPanel, which must
    // pass entry.sha (the full %H) as the ref — not entry.key (a NUL-joined
    // occurrence key, an invalid rev) nor entry.shortHash. The note echoes the
    // full shas git received, so their presence proves entry.sha specifically.
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "b.txt", "b\n", "add b");
    const addb = repo.git("rev-parse HEAD").trim();
    const initial = repo.git("rev-parse HEAD~1").trim();
    harness = await launchApp(repo, { width: 200 });
    await harness.waitForText("add b");

    await harness.press("4");
    await harness.press("]");
    await harness.waitForText("reflog:"); // cursor on the top ("add b") entry

    await harness.type("W");
    await harness.waitForText("Diffing"); // the menu
    await harness.press("RETURN"); // mark the "add b" entry
    await harness.waitForText("select any ref");

    await harness.press("j"); // → the initial-commit entry
    await harness.waitForText("diffing"); // "diffing <short> → <short>"
    // Full shas in the note — the discriminator against shortHash/key.
    const frame = await harness.waitForText(`git diff ${addb} ${initial}`);
    expect(frame).toContain("b.txt"); // a real, non-erroring diff rendered
  });

  test("w creates a detached worktree at the reflog entry's commit (git state)", async () => {
    // The worktree-from-ref route wires open({ base: selectedReflogEntry.sha }).
    // A regression passing entry.key would make `git worktree add` fail; the
    // resulting worktree HEAD proves the entry's real commit was used.
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "b.txt", "b\n", "add b");
    const addb = repo.git("rev-parse HEAD").trim();
    const addbShort = repo.git("rev-parse --short HEAD").trim();
    const target = path.join(path.dirname(repo.root), "reflogpeek");
    const disposeRepo = repo.dispose;
    repo.dispose = () => {
      fs.rmSync(target, { recursive: true, force: true });
      disposeRepo();
    };
    harness = await launchApp(repo);
    await harness.waitForText("add b");

    await harness.press("4");
    await harness.press("]");
    await harness.waitForText("reflog:"); // top entry = the "add b" commit
    await harness.press("w");
    // The menu names the ref by its shortHash label (refLabel).
    const menu = await harness.waitForText("New worktree from");
    expect(menu).toContain(addbShort);
    await harness.press("j"); // detached route
    await harness.press("RETURN");
    await harness.waitForText("Worktree name");
    await harness.type("reflogpeek");
    await harness.press("RETURN");
    await harness.waitForText("Worktree location");
    await harness.press("RETURN");
    await harness.waitForText("added worktree detached");

    expect(execSync("git rev-parse HEAD", { cwd: target, encoding: "utf8" }).trim()).toBe(addb);
    expect(execSync("git branch --show-current", { cwd: target, encoding: "utf8" }).trim()).toBe(
      "",
    );
  });

  test("a [stage undo] entry renders after z undoes a commit (text only)", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "b.txt", "b\n", "add b");
    harness = await launchApp(repo);
    await harness.waitForText("add b");

    // A real undo tags itself "[stage undo]" in the reflog.
    await harness.press("z");
    await harness.waitForText("Undo?");
    await harness.press("y");
    await harness.waitForText("undone");

    await harness.press("4");
    await harness.press("]");
    // The tag renders (color is PTY territory — assert only the text).
    await harness.waitForText("[stage undo]");
  });
});
