import { afterEach, beforeEach, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { undoCheckout, undoHardReset, undoSoftReset } from "./mutations";
import { planRangeRebase, runTodoRebase } from "./rebase";
import { loadReflog, nextRedoAction, nextUndoAction } from "./reflog";

let root: string;
const git = (args: string) =>
  execSync(`git ${args}`, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

function commit(subject: string) {
  fs.appendFileSync(path.join(root, "f.txt"), `${subject}\n`);
  git("add -A");
  git(`commit -qm "${subject}"`);
  return git("rev-parse HEAD").trim();
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "stage-reflog-test-"));
  git("init -q -b main");
  git("config user.email t@t");
  git("config user.name t");
  git("config commit.gpgsign false");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

test("an unborn repo has nothing to undo, not an error", async () => {
  expect(await loadReflog(root)).toEqual([]);
  expect(nextUndoAction([])).toBeNull();
  expect(nextRedoAction([])).toBeNull();
});

test("each entry carries the commit's short hash and subject (%h/%s), plus %gs last", async () => {
  const first = commit("one");
  const second = commit("two");

  const entries = await loadReflog(root);
  // Newest first: the two commit entries.
  expect(entries[0]).toMatchObject({ sha: second, subject: "two" });
  expect(entries[1]).toMatchObject({ sha: first, subject: "one" });
  // shortHash (%h) is an abbreviation of the full sha.
  expect(second.startsWith(entries[0]!.shortHash)).toBe(true);
  expect(entries[0]!.shortHash.length).toBeGreaterThan(0);
  // message is %gs (the reflog subject), distinct from the commit subject %s.
  expect(entries[0]!.message).toContain("commit");
  expect(entries[1]!.message).toContain("initial");
});

test("a merge entry carries BOTH parents (%P) so a copied merge cherry-picks with -m1", async () => {
  commit("base");
  git("checkout -qb topic");
  // Distinct files on each side so the merge is conflict-free.
  fs.writeFileSync(path.join(root, "topic.txt"), "topic\n");
  git("add -A");
  git('commit -qm "topic-work"');
  git("checkout -q main");
  fs.writeFileSync(path.join(root, "main.txt"), "main\n");
  git("add -A");
  git('commit -qm "main-work"');
  git("merge -q --no-ff --no-edit topic");
  const merge = git("rev-parse HEAD").trim();

  const entries = await loadReflog(root);
  const mergeEntry = entries.find((e) => e.sha === merge);
  // Without the real parent count the adapted Commit reports parents: [] and
  // git refuses the merge cherry-pick (128, "no -m option given").
  expect(mergeEntry?.parents).toHaveLength(2);
  // A plain commit has exactly one parent; a root commit has none.
  const rootEntry = entries[entries.length - 1];
  expect(rootEntry?.parents).toHaveLength(0);
});

test("a commit undoes as a soft reset to the previous tip", async () => {
  const first = commit("one");
  const second = commit("two");

  const action = nextUndoAction(await loadReflog(root));
  expect(action).toEqual({ kind: "commit", from: first, to: second });

  await undoSoftReset(root, action!.from, "undo");
  expect(git("rev-parse HEAD").trim()).toBe(first);
  // Soft: the commit's changes came back STAGED — nothing lost.
  expect(git("diff --cached --stat")).toContain("f.txt");
});

test("a checkout undoes by naming where HEAD came from", async () => {
  commit("one");
  git("checkout -qb feature");

  const action = nextUndoAction(await loadReflog(root));
  expect(action).toEqual({ kind: "checkout", from: "main", to: "feature" });

  await undoCheckout(root, action!.from, "undo");
  expect(git("branch --show-current").trim()).toBe("main");
});

test("a whole rebase collapses into ONE action, undone by hard reset", async () => {
  commit("one");
  const b = commit("two");
  const before = commit("three");
  const plan = await planRangeRebase(root, [before, b], "drop");
  if ("error" in plan) throw new Error(plan.error);
  await runTodoRebase(root, plan);
  const after = git("rev-parse HEAD").trim();

  const action = nextUndoAction(await loadReflog(root));
  expect(action).toEqual({ kind: "rebase", from: before, to: after });

  await undoHardReset(root, action!.from, "undo");
  expect(git("rev-parse HEAD").trim()).toBe(before);
  expect(git("log --format=%s").trim().split("\n")).toEqual(["three", "two", "one"]);
});

test("an ABORTED rebase is a non-action (from === to) — undo skips past it", async () => {
  // A conflicting rebase, then abort: HEAD ends where it started.
  commit("base");
  git("checkout -qb side");
  fs.writeFileSync(path.join(root, "f.txt"), "side\n");
  git("commit -qam side-edit");
  git("checkout -q main");
  fs.writeFileSync(path.join(root, "f.txt"), "main\n");
  git("commit -qam main-edit");
  const mainTip = git("rev-parse HEAD").trim();
  try {
    git("rebase side");
  } catch {
    // Expected conflict.
  }
  git("rebase --abort");

  const action = nextUndoAction(await loadReflog(root));
  // Not the aborted rebase: the newest REAL action is the main-edit commit.
  expect(action?.kind).toBe("commit");
  expect(action?.to).toBe(mainTip);
});

test("mid-rebase reports currentRebase instead of guessing", async () => {
  commit("base");
  git("checkout -qb side");
  fs.writeFileSync(path.join(root, "f.txt"), "side\n");
  git("commit -qam side-edit");
  git("checkout -q main");
  fs.writeFileSync(path.join(root, "f.txt"), "main\n");
  git("commit -qam main-edit");
  try {
    git("rebase side");
  } catch {
    // Paused on the conflict — rebase (start) has no finish above it.
  }

  const action = nextUndoAction(await loadReflog(root));
  expect(action?.kind).toBe("currentRebase");
  git("rebase --abort");
});

test("undo tags skip already-undone actions; redo finds the last undone one", async () => {
  commit("one");
  const second = commit("two");
  const third = commit("three");

  // Undo "three": tagged, so the next undo target is "two"'s commit action.
  let action = nextUndoAction(await loadReflog(root));
  expect(action?.to).toBe(third);
  await undoSoftReset(root, action!.from, "undo");
  git("reset -q"); // clear the re-staged changes so the tree stays simple

  action = nextUndoAction(await loadReflog(root));
  expect(action).toMatchObject({ kind: "commit", to: second });

  // Redo replays the most recently undone action ("three").
  const redo = nextRedoAction(await loadReflog(root));
  expect(redo?.to).toBe(third);
  await undoHardReset(root, redo!.to, "redo");
  expect(git("rev-parse HEAD").trim()).toBe(third);

  // The redo tag consumed the undo: nothing left to redo.
  expect(nextRedoAction(await loadReflog(root))).toBeNull();
});

test("redo is null when the newest action was never undone", async () => {
  commit("one");
  commit("two");
  expect(nextRedoAction(await loadReflog(root))).toBeNull();
});

test("undoHardReset autostashes dirty tracked files around the reset", async () => {
  // g.txt exists in BOTH states so the popped stash applies cleanly; the
  // undone span only moves f.txt.
  fs.writeFileSync(path.join(root, "g.txt"), "steady\n");
  commit("one");
  const before = git("rev-parse HEAD").trim();
  commit("two");
  fs.writeFileSync(path.join(root, "g.txt"), "uncommitted work\n");

  await undoHardReset(root, before, "undo");
  expect(git("rev-parse HEAD").trim()).toBe(before);
  // The dirty edit survived the hard reset and is back in the worktree.
  expect(fs.readFileSync(path.join(root, "g.txt"), "utf8")).toBe("uncommitted work\n");
  expect(git("stash list").trim()).toBe(""); // popped, not leaked
});

test("a submodule-only dirty tree must NOT pop an unrelated stash", async () => {
  // The trap: a dirty submodule POINTER reads as dirty, but `stash push`
  // DECLINES it (exit 0, no stash created) — a blind pop after the reset
  // would then destroy whatever stash the user had parked on top.
  const sub = fs.mkdtempSync(path.join(os.tmpdir(), "stage-reflog-sub-"));
  try {
    execSync("git init -q -b main && git config user.email t@t && git config user.name t", {
      cwd: sub,
      shell: "/bin/sh",
    });
    fs.writeFileSync(path.join(sub, "s.txt"), "one\n");
    execSync("git add -A && git commit -qm sub-one", { cwd: sub, shell: "/bin/sh" });

    commit("one");
    const before = git("rev-parse HEAD").trim();
    git(`-c protocol.file.allow=always submodule add -q ${JSON.stringify(sub)} vendor`);
    git("commit -qm add-submodule");

    // Park an unrelated stash the user cares about.
    fs.appendFileSync(path.join(root, "f.txt"), "precious\n");
    git("stash push -q -m precious-stash");

    // Advance the submodule pointer (inside the CLONE at vendor/): the
    // super-repo is now "dirty" with a change git stash cannot carry.
    const vendor = path.join(root, "vendor");
    fs.writeFileSync(path.join(vendor, "s.txt"), "two\n");
    execSync("git config user.email t@t && git config user.name t && git commit -qam sub-two", {
      cwd: vendor,
      shell: "/bin/sh",
    });

    const target = git("rev-parse HEAD~1").trim();
    expect(target).toBe(before);
    await undoHardReset(root, target, "undo");

    expect(git("rev-parse HEAD").trim()).toBe(before);
    // The user's stash is UNTOUCHED — the pop must not have fired.
    expect(git("stash list")).toContain("precious-stash");
  } finally {
    fs.rmSync(sub, { recursive: true, force: true });
  }
});

test("an intent-to-add entry refuses the undo BEFORE moving HEAD", async () => {
  commit("one");
  const before = git("rev-parse HEAD").trim();
  commit("two");
  const tip = git("rev-parse HEAD").trim();
  fs.writeFileSync(path.join(root, "new.txt"), "x\n");
  git("add -N new.txt"); // stash push refuses intent-to-add entries

  let failure: unknown = null;
  try {
    await undoHardReset(root, before, "undo");
  } catch (error) {
    failure = error;
  }
  expect(String(failure)).toContain("cannot autostash");
  expect(git("rev-parse HEAD").trim()).toBe(tip); // HEAD never moved
});

test("a NEW action after an undo becomes the next undo target (counter resets)", async () => {
  commit("one");
  const second = commit("two");
  const action = nextUndoAction(await loadReflog(root));
  await undoSoftReset(root, action!.from, "undo");
  git("reset -q"); // unstage so the next commit is clean

  const third = commit("three");
  // The fresh commit outranks the old chain: z targets IT, not "one".
  const next = nextUndoAction(await loadReflog(root));
  expect(next).toMatchObject({ kind: "commit", to: third });
  expect(next?.to).not.toBe(second);
});

test("a CONFLICTING autostash pop reports honestly and keeps the stash", async () => {
  // The dirty edit rewrites the same lines the undone span changed — the pop
  // cannot apply cleanly onto the reset state.
  commit("one");
  const before = git("rev-parse HEAD").trim();
  commit("two");
  fs.writeFileSync(path.join(root, "f.txt"), "uncommitted work\n");

  let failure: unknown = null;
  try {
    await undoHardReset(root, before, "undo");
  } catch (error) {
    failure = error;
  }
  // The undo itself LANDED; only the restore conflicted, and the message
  // must say both things (the autostash-conflict notice idiom).
  expect(String(failure)).toContain("kept in stash");
  expect(git("rev-parse HEAD").trim()).toBe(before);
  expect(git("stash list")).toContain("stage undo autostash");
});
