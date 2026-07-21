import { afterEach, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findBaseBranch } from "./branches";
import { moveCommitsToNewBranchOffBase, moveCommitsToNewBranchStacked } from "./mutations";
import { readRepoActivity } from "./repo";

let dirs: string[] = [];
const q = (s: string) => JSON.stringify(s);
const git = (args: string, cwd: string) =>
  execSync(`git ${args}`, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/** A fresh working repo on `branch`, tracked for cleanup. */
function mkRepo(branch: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "stage-move-"));
  dirs.push(root);
  git(`init -q -b ${branch}`, root);
  git("config user.email t@t", root);
  git("config user.name t", root);
  git("config commit.gpgsign false", root);
  return root;
}

/** A bare repo usable as a file:// remote, tracked for cleanup. */
function bare(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stage-move-remote-"));
  dirs.push(dir);
  git(`init -q -b main --bare ${q(dir)}`, os.tmpdir());
  return dir;
}

/** Append `subject` to `file`, commit it, return the new HEAD sha. */
function commit(root: string, subject: string, file = "f.txt"): string {
  fs.appendFileSync(path.join(root, file), `${subject}\n`);
  git("add -A", root);
  git(`commit -qm ${q(subject)}`, root);
  return git("rev-parse HEAD", root).trim();
}

/** A repo on `main` whose `main` has an upstream (origin/main) at the tip. */
function repoWithUpstreamMain(): string {
  const root = mkRepo("main");
  const remote = bare();
  git(`remote add origin ${q(remote)}`, root);
  commit(root, "base");
  git("push -q -u origin main", root);
  return root;
}

afterEach(() => {
  for (const dir of dirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  dirs = [];
});

// ── stacked ───────────────────────────────────────────────────────────────────

test("stacked, clean: two unpushed commits move to a new branch; old branch resets to upstream", async () => {
  const root = repoWithUpstreamMain();
  const upstreamSha = git("rev-parse origin/main", root).trim();
  commit(root, "one");
  const headSha = commit(root, "two");

  const result = await moveCommitsToNewBranchStacked(root, "feature");

  expect(result).toEqual({ movedCount: 2, oldBranch: "main", newBranch: "feature" });
  expect(git("branch --show-current", root).trim()).toBe("feature");
  // The new branch holds the moved commits; the old branch is rewound to @{u}.
  expect(git("rev-parse HEAD", root).trim()).toBe(headSha);
  expect(git("rev-parse main", root).trim()).toBe(upstreamSha);
  expect(git("log --format=%s feature", root).trim().split("\n")).toEqual(["two", "one", "base"]);
});

test("stacked, dirty: the uncommitted change survives onto the new branch via pop", async () => {
  const root = mkRepo("main");
  const remote = bare();
  git(`remote add origin ${q(remote)}`, root);
  // g.txt is committed at base and never touched by the moved commits, so a pop
  // of a dirty edit to it applies cleanly.
  fs.writeFileSync(path.join(root, "g.txt"), "g-base\n");
  commit(root, "base");
  git("push -q -u origin main", root);
  commit(root, "one");
  commit(root, "two");
  fs.writeFileSync(path.join(root, "g.txt"), "dirty edit\n");

  const result = await moveCommitsToNewBranchStacked(root, "feature");

  expect(result.movedCount).toBe(2);
  expect(git("branch --show-current", root).trim()).toBe("feature");
  expect(fs.readFileSync(path.join(root, "g.txt"), "utf8")).toBe("dirty edit\n");
  expect(git("stash list", root).trim()).toBe(""); // popped, not leaked
});

test("stacked, no upstream: clean error, no branch created, HEAD untouched", async () => {
  const root = mkRepo("main"); // never pushed → main has no @{u}
  const headSha = commit(root, "base");

  let failure: unknown = null;
  try {
    await moveCommitsToNewBranchStacked(root, "feature");
  } catch (error) {
    failure = error;
  }

  expect(String(failure)).toContain("no upstream");
  expect(git("branch --list feature", root).trim()).toBe("");
  expect(git("rev-parse HEAD", root).trim()).toBe(headSha);
  expect(git("branch --show-current", root).trim()).toBe("main");
});

test("stacked, stash declined (intent-to-add): error with guidance, branch NOT created, HEAD untouched", async () => {
  const root = repoWithUpstreamMain();
  commit(root, "one");
  const headSha = commit(root, "two");
  // `git add -N` makes an intent-to-add entry, which `stash push` refuses.
  fs.writeFileSync(path.join(root, "new.txt"), "x\n");
  git("add -N new.txt", root);

  let failure: unknown = null;
  try {
    await moveCommitsToNewBranchStacked(root, "feature");
  } catch (error) {
    failure = error;
  }

  expect(String(failure)).toContain("cannot autostash");
  // The branch created up front was unwound on the refusal.
  expect(git("branch --list feature", root).trim()).toBe("");
  expect(git("rev-parse HEAD", root).trim()).toBe(headSha);
  expect(git("branch --show-current", root).trim()).toBe("main");
});

// A genuine pop conflict is UNREACHABLE in the stacked variant: the sequence
// returns the worktree to the exact commit the stash was taken from (the new
// branch points at the original HEAD), so the stashed diff always reapplies
// cleanly. The onPopConflict path stays as defence, exercised for real by the
// off-base variant below and by undoHardReset's existing conflict test.

// ── off-base ──────────────────────────────────────────────────────────────────

/** On `feature` (branched + pushed from base) with two unpushed commits, `main`
 *  sitting at the same base. Returns { root, headSha, featureUpstream }. */
function offBaseFixture(): { root: string; headSha: string; featureUpstream: string } {
  const root = mkRepo("main");
  const remote = bare();
  git(`remote add origin ${q(remote)}`, root);
  commit(root, "base");
  git("push -q -u origin main", root);
  git("checkout -q -b feature", root);
  git("push -q -u origin feature", root);
  const featureUpstream = git("rev-parse origin/feature", root).trim();
  commit(root, "one");
  const headSha = commit(root, "two");
  return { root, headSha, featureUpstream };
}

test("off-base, clean: the commits replay onto the base as a new branch; old branch resets to upstream", async () => {
  const { root, featureUpstream } = offBaseFixture();

  const result = await moveCommitsToNewBranchOffBase(root, "rescued", "main");

  expect(result).toEqual({ movedCount: 2, oldBranch: "feature", newBranch: "rescued" });
  expect(git("branch --show-current", root).trim()).toBe("rescued");
  // rescued = base (main's tip) + the two replayed commits.
  expect(git("log --format=%s rescued", root).trim().split("\n")).toEqual(["two", "one", "base"]);
  // The old branch is rewound to its upstream, its worktree files intact on the new one.
  expect(git("rev-parse feature", root).trim()).toBe(featureUpstream);
  expect(fs.readFileSync(path.join(root, "f.txt"), "utf8")).toBe("base\none\ntwo\n");
});

test("off-base, conflict: FULL ROLLBACK restores every ref, the tree, and the stash", async () => {
  const root = mkRepo("main");
  const remote = bare();
  git(`remote add origin ${q(remote)}`, root);
  // g.txt (the soon-to-be-dirty file) and f.txt both exist at base.
  fs.writeFileSync(path.join(root, "g.txt"), "g-base\n");
  commit(root, "base");
  git("push -q -u origin main", root);
  git("checkout -q -b feature", root);
  git("push -q -u origin feature", root);
  const headSha = commit(root, "one"); // feature: f.txt gains "one"
  // main diverges on f.txt so replaying "one" onto it conflicts.
  git("checkout -q main", root);
  fs.writeFileSync(path.join(root, "f.txt"), "main rewrite\n");
  git("add -A", root);
  git("commit -qm mainwork", root);
  git("checkout -q feature", root);
  // A dirty tracked edit that must come back after the rollback.
  fs.writeFileSync(path.join(root, "g.txt"), "dirty edit\n");

  let failure: unknown = null;
  try {
    await moveCommitsToNewBranchOffBase(root, "rescued", "main");
  } catch (error) {
    failure = error;
  }

  expect(String(failure)).toContain("use the stacked variant");
  expect(git("branch --show-current", root).trim()).toBe("feature");
  expect(git("rev-parse feature", root).trim()).toBe(headSha); // old branch untouched
  expect(git("branch --list rescued", root).trim()).toBe(""); // new branch gone
  expect(readRepoActivity(path.join(root, ".git"))).toBe("normal"); // no cherry-pick in progress
  expect(fs.readFileSync(path.join(root, "g.txt"), "utf8")).toBe("dirty edit\n"); // restored
  expect(git("stash list", root).trim()).toBe(""); // popped, not leaked
});

test("off-base, merge commit in range: refusal, nothing changed", async () => {
  const { root, headSha: featureBeforeMerge } = offBaseFixture();
  // Fold a side branch back in with a real merge commit inside the unpushed range.
  git("checkout -q -b side", root);
  commit(root, "side-work", "s.txt");
  git("checkout -q feature", root);
  git("merge --no-ff --no-edit -m merge side", root);
  const headSha = git("rev-parse feature", root).trim();
  expect(headSha).not.toBe(featureBeforeMerge); // the merge advanced feature

  let failure: unknown = null;
  try {
    await moveCommitsToNewBranchOffBase(root, "rescued", "main");
  } catch (error) {
    failure = error;
  }

  expect(String(failure)).toContain("merge commit");
  expect(git("rev-parse feature", root).trim()).toBe(headSha);
  expect(git("branch --show-current", root).trim()).toBe("feature");
  expect(git("branch --list rescued", root).trim()).toBe("");
});

test("off-base, taken branch name: refusal BEFORE the autostash — dirty tree untouched, no stash", async () => {
  const { root, headSha } = offBaseFixture();
  git("branch taken", root);
  // The dirty edit proves the refusal fires before the stash push: a later
  // `checkout -b` failure would strand this in a stash nothing pops.
  fs.appendFileSync(path.join(root, "f.txt"), "dirty edit\n");

  let failure: unknown = null;
  try {
    await moveCommitsToNewBranchOffBase(root, "taken", "main");
  } catch (error) {
    failure = error;
  }

  expect(String(failure)).toContain("already exists");
  expect(git("rev-parse feature", root).trim()).toBe(headSha);
  expect(git("branch --show-current", root).trim()).toBe("feature");
  expect(git("stash list", root).trim()).toBe(""); // never stashed
  expect(fs.readFileSync(path.join(root, "f.txt"), "utf8")).toContain("dirty edit");
});

test("off-base, checkout fails AFTER the autostash (untracked collision): the stash is popped back, not stranded", async () => {
  const { root, headSha } = offBaseFixture();
  // main gains a tracked file AFTER feature forked, so checking out a main-based
  // branch must materialise it in the worktree.
  git("checkout -q main", root);
  fs.writeFileSync(path.join(root, "newdoc.md"), "from main\n");
  git("add -A", root);
  git("commit -qm add-newdoc", root);
  git("checkout -q feature", root);
  // An UNTRACKED file colliding with main's newdoc.md — `checkout -b` refuses,
  // but only AFTER the name check passes and the autostash has already run.
  fs.writeFileSync(path.join(root, "newdoc.md"), "local untracked\n");
  // A dirty tracked edit forces the autostash; it must survive the failure.
  fs.appendFileSync(path.join(root, "f.txt"), "dirty edit\n");

  let failure: unknown = null;
  try {
    await moveCommitsToNewBranchOffBase(root, "rescued", "main");
  } catch (error) {
    failure = error;
  }

  expect(String(failure)).toContain("cannot create rescued");
  expect(git("branch --show-current", root).trim()).toBe("feature"); // never switched
  expect(git("rev-parse feature", root).trim()).toBe(headSha);
  expect(git("branch --list rescued", root).trim()).toBe(""); // no branch made
  expect(git("stash list", root).trim()).toBe(""); // popped back, NOT stranded
  expect(fs.readFileSync(path.join(root, "f.txt"), "utf8")).toContain("dirty edit"); // restored
  expect(fs.readFileSync(path.join(root, "newdoc.md"), "utf8")).toBe("local untracked\n");
});

// ── findBaseBranch ─────────────────────────────────────────────────────────────

test("findBaseBranch: a local main is the base", async () => {
  const root = mkRepo("main");
  commit(root, "base");
  expect(await findBaseBranch(root)).toEqual({ ref: "refs/heads/main", shortName: "main" });
});

test("findBaseBranch: only master present", async () => {
  const root = mkRepo("master");
  commit(root, "base");
  expect(await findBaseBranch(root)).toEqual({ ref: "refs/heads/master", shortName: "master" });
});

test("findBaseBranch: no local main/master but origin/main exists", async () => {
  const root = mkRepo("dev");
  const remote = bare();
  git(`remote add origin ${q(remote)}`, root);
  commit(root, "base");
  git("push -q origin dev:main", root); // seeds the remote's main
  git("fetch -q origin", root); // creates refs/remotes/origin/main locally
  expect(await findBaseBranch(root)).toEqual({
    ref: "refs/remotes/origin/main",
    shortName: "origin/main",
  });
});

test("findBaseBranch: none of the conventional names → null", async () => {
  const root = mkRepo("dev");
  commit(root, "base");
  expect(await findBaseBranch(root)).toBeNull();
});
