/**
 * The terminal-handover verbs: `C` commits through $EDITOR and `<c-t>` opens
 * git difftool. Both suspend the renderer and block on a REAL child process, so
 * these drive real commands — a recording script standing in for the difftool —
 * and assert on what git did and what the child was handed.
 *
 * NOTHING here may spawn `git commit`. git honours GIT_EDITOR over
 * core.editor, and a child gets a SNAPSHOT of the environment (Bun.spawnSync
 * does not observe a later delete), so a fixture editor cannot be made to win
 * in-process — and on a machine exporting GIT_EDITOR=vim the editor would open
 * on the test runner's own stdin and block the synchronous spawn forever.
 * test/pty/smoke.test.ts owns every commit case that reaches git, because it
 * spawns the binary and sets the child's env. What stays here is the guard
 * that refuses BEFORE any spawn, plus the difftool cases, which are safe
 * because the fixture's LOCAL diff.tool config outranks anything global.
 */

import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createFixtureRepo,
  launchApp,
  seedBasicRepo,
  seedMergeConflict,
  type AppHarness,
} from "./harness";

// The developer's own ~/.gitconfig must not reach these tests: with a real
// `diff.tool` set there, the no-difftool case would not just fail — the app
// would LAUNCH that tool (a GUI, or vimdiff on the runner's stdin) from inside
// bun test and block on it. Module scope, because gitRunner builds each child's
// env from process.env at spawn time.
process.env["GIT_CONFIG_GLOBAL"] = "/dev/null";
process.env["GIT_CONFIG_SYSTEM"] = "/dev/null";

let harness: AppHarness | null = null;
let toolDir: string | null = null;

afterEach(async () => {
  await harness?.dispose();
  harness = null;
  if (toolDir) {
    fs.rmSync(toolDir, { recursive: true, force: true });
    toolDir = null;
  }
});

/** Scripts live OUTSIDE the repo: inside, they would show up as untracked rows
 *  and shift the very selection the verb is supposed to act on. */
function scriptDir() {
  toolDir ??= fs.mkdtempSync(path.join(os.tmpdir(), "stage-handover-"));
  return toolDir;
}

/**
 * A difftool that records what it was handed instead of opening anything:
 * the two paths, and — for a file pair — the CONTENT of each side, which is
 * what pins the direction of the comparison. Under --dir-diff the sides are
 * directories, so the content columns come out empty.
 */
function fakeDifftool(repo: ReturnType<typeof createFixtureRepo>) {
  const log = path.join(scriptDir(), "difftool.log");
  const script = path.join(scriptDir(), "difftool.sh");
  fs.writeFileSync(
    script,
    `#!/bin/sh\nprintf '%s|%s|%s|%s\\n' "$1" "$2" "$(cat "$1" 2>/dev/null | tr -d '\\n')" "$(cat "$2" 2>/dev/null | tr -d '\\n')" >> ${JSON.stringify(log)}\n`,
    { mode: 0o755 },
  );
  repo.git("config diff.tool faketool");
  // SINGLE quotes: repo.git goes through a shell, and $LOCAL/$REMOTE are git's
  // placeholders — double quotes would let the outer shell expand them to
  // nothing before git ever stored the value.
  repo.git(`config difftool.faketool.cmd '${script} "$LOCAL" "$REMOTE"'`);
  return () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "");
}

test("C refuses with nothing staged, before handing the terminal over", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("src/app.ts", "const alpha = 2;\n"); // unstaged only
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("src/app.ts");

  await harness.press("c", { shift: true });

  await harness.waitForText("nothing staged to commit");
  // The guard runs before the spawn, so no commit exists to have been made.
  expect(repo.git("log --oneline").split("\n").filter(Boolean)).toHaveLength(1);
});

test("ctrl+t hands the selected files row to the difftool", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("src/app.ts", "const alpha = 2;\n");
  const recorded = fakeDifftool(repo);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("src/app.ts");

  await harness.press("t", { ctrl: true });

  await harness.waitUntil(() => recorded().includes("app.ts"), "difftool ran on the file");
  // LOCAL is git's temp copy of the old side; REMOTE is the WORKTREE file,
  // repo-relative — i.e. the unstaged comparison the panel is showing, which
  // is exactly what --cached would have replaced with an index copy.
  expect(recorded().trim().split("|")[1]).toBe("src/app.ts");
});

test("ctrl+t on a commit diffs the whole tree against its parent", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("src/app.ts", "const alpha = 2;\n");
  repo.git("add -A");
  repo.git('commit -qm "second"');
  const recorded = fakeDifftool(repo);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("second");

  await harness.press("4"); // commits panel
  await harness.press("t", { ctrl: true });

  await harness.waitUntil(() => recorded().trim() !== "", "difftool ran on the commit");
  // --dir-diff invokes the tool ONCE with two checked-out TREES, not once per
  // file: that IS the whole-commit comparison, and it is why neither side is
  // the worktree path the files-panel case hands over.
  const [left, right] = recorded().trim().split("|");
  expect(left?.endsWith("/left/")).toBe(true);
  expect(right?.endsWith("/right/")).toBe(true);
});

test("without diff.tool configured it refuses instead of launching git's fallback", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("src/app.ts", "const alpha = 2;\n");
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("src/app.ts");

  await harness.press("t", { ctrl: true });

  // Probed: git would print a wall of explanation and then walk a candidate
  // list (opendiff/kompare/emerge/vimdiff/…), launching whichever exists — on
  // a terminal we just suspended. That is the guard's whole reason.
  await harness.waitForText("no difftool");
});

test("the files row compares index↔worktree, and HEAD↔index once fully staged", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("src/app.ts", "STAGED\n");
  repo.git("add src/app.ts");
  repo.write("src/app.ts", "DIRTY\n"); // staged AND further modified
  const recorded = fakeDifftool(repo);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("src/app.ts");

  await harness.press("t", { ctrl: true });
  await harness.waitUntil(() => recorded().trim() !== "", "difftool ran");
  // Unstaged changes exist → NO --cached, so git compares the INDEX against
  // the worktree: left is the staged blob, right the live file.
  const worktree = recorded().trim().split("|");
  expect(worktree[2]).toBe("STAGED");
  expect(worktree[3]).toBe("DIRTY");

  // Stage the rest. Index and worktree now match, so WITHOUT --cached git
  // would find no difference and never launch the tool at all — that it runs,
  // against HEAD, IS the --cached rule.
  fs.writeFileSync(path.join(scriptDir(), "difftool.log"), "");
  await harness.press(" ");
  await harness.waitForText("M. src/app.ts");
  await harness.press("t", { ctrl: true });
  await harness.waitUntil(() => recorded().trim() !== "", "difftool ran on the index");
  const cached = recorded().trim().split("|");
  expect(cached[2]).toContain("const alpha = 1;"); // HEAD's content
  expect(cached[3]).toBe("DIRTY"); // the index's
});

test("a directory row hands over the whole subtree", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("src/app.ts", "const alpha = 2;\n");
  repo.write("src/ui/panel.ts", "export const p = 1;\n");
  repo.git("add -A");
  repo.git('commit -qm "add ui"');
  repo.write("src/ui/panel.ts", "export const p = 2;\n");
  const recorded = fakeDifftool(repo);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("src/ui/panel.ts");
  await harness.press("`"); // tree mode, so a DIR row can be selected
  await harness.waitForText("▾  src/");
  // The cursor keeps its FILE across the toggle (identity restore), so jump to
  // the top explicitly — the dir row is what this test is about.
  await harness.press("<");
  await harness.waitForText("1/");

  await harness.press("t", { ctrl: true });

  await harness.waitUntil(() => recorded().trim() !== "", "difftool ran on the dir");
  // --dir-diff: two TREES, not the single file pair a file row produces.
  const [left, right] = recorded().trim().split("|");
  expect(left).toContain("git-difftool");
  expect(right).toContain("git-difftool");
});

test("a marked diffing ref becomes the left side, and W's swap reverses it", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.git("checkout -qb other");
  repo.write("src/app.ts", "OTHER BRANCH\n");
  repo.git("add -A");
  // Dated into the past so the `-committerdate` branch sort is DETERMINISTIC.
  // Seeded back to back these two tie at second granularity, and the tie broke
  // by refname (main first) — until the clock happened to tick between them,
  // which put `other` first and made the j below mark the wrong branch.
  repo.git('commit -qm "other work"', { GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z" });
  repo.git("checkout -q main");
  repo.write("src/app.ts", "MAIN WORKTREE\n"); // the files panel needs a row
  const recorded = fakeDifftool(repo);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("other");

  // Mark `other` as the diff base from the branches panel (W → first item).
  await harness.press("3");
  await harness.press("j"); // main is first (checked out); `other` is next
  await harness.press("w", { shift: true });
  await harness.waitForText("Diffing");
  await harness.press("RETURN");
  await harness.waitForText("diffing other");

  // Now ctrl+t on a FILE: the marked ref replaces the left side, so the tool
  // sees the branch's content on the left — not the index's.
  await harness.press("2");
  await harness.press("t", { ctrl: true });
  await harness.waitUntil(() => recorded().trim() !== "", "difftool ran against the mark");
  expect(recorded().trim().split("|")[2]).toBe("OTHER BRANCH");
});

test("refuses a ref git would read as an option, and runs nothing", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  const marker = path.join(scriptDir(), "pwned");
  // `git branch` refuses this name; update-ref creates it anyway, and a tag of
  // this shape survives `git clone` — so a cloned repo can carry one.
  repo.git(`update-ref 'refs/tags/--extcmd=touch\${IFS}${marker}' HEAD`);
  fakeDifftool(repo);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[3] Branches");

  await harness.press("3");
  await harness.press("]"); // → remotes
  await harness.press("]"); // → tags
  await harness.waitForText("extcmd");
  await harness.press("t", { ctrl: true });

  await harness.waitForText("refusing a ref");
  expect(fs.existsSync(marker)).toBe(false);
});

test("a ROOT commit diffs against the empty tree instead of a bad revision", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo); // exactly one commit, so HEAD has no parent
  const recorded = fakeDifftool(repo);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("initial commit");

  await harness.press("4");
  await harness.press("t", { ctrl: true });

  // `<sha>^` would be `fatal: bad revision` on a terminal we immediately
  // repaint — the user would see only "✗ difftool exited 1".
  await harness.waitUntil(() => recorded().trim() !== "", "difftool ran on the root commit");
  const [left, right] = recorded().trim().split("|");
  expect(left).toContain("git-difftool");
  expect(right).toContain("git-difftool");
});

test("rows git cannot diff say why instead of flashing the terminal", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("fresh.ts", "export const f = 1;\n"); // untracked
  const recorded = fakeDifftool(repo);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("fresh.ts");

  await harness.press("t", { ctrl: true });

  // git exits 0 having diffed nothing here, which through a suspend/resume
  // reads as a dead key.
  await harness.waitForText("untracked");
  expect(recorded().trim()).toBe("");
});

test("a conflicted row refuses rather than dumping a combined diff", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  seedMergeConflict(repo);
  const recorded = fakeDifftool(repo);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("UU");

  await harness.press("t", { ctrl: true });

  // `git difftool` on an unmerged path writes `diff --cc` to stdout and never
  // launches the tool — invisible behind the resume.
  await harness.waitForText("conflicted");
  expect(recorded().trim()).toBe("");
});
