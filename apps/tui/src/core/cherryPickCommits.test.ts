/**
 * Golden tests for cherryPickCommits (the copy-buffer paste): real throwaway
 * repos under the OS temp dir, real git, assertions on the resulting log /
 * worktree / stash. Covers ordering, redundant-commit keeping, merge -m1, and
 * the autostash dance's three endings (clean pop, kept-on-pick-conflict,
 * pop-conflict).
 */

import { afterEach, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cherryPickCommits } from "./mutations";
import { readRepoActivity } from "./repo";

let dirs: string[] = [];
const git = (args: string, cwd: string) =>
  execSync(`git ${args}`, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

function mkRepo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "stage-cp-"));
  dirs.push(root);
  git("init -q -b main", root);
  git("config user.email t@t", root);
  git("config user.name t", root);
  git("config commit.gpgsign false", root);
  return root;
}

/** Write `content` to `file` (overwrite), commit it, return the new HEAD sha. */
function commit(root: string, file: string, content: string, subject: string): string {
  fs.writeFileSync(path.join(root, file), content);
  git("add -A", root);
  git(`commit -qm ${JSON.stringify(subject)}`, root);
  return git("rev-parse HEAD", root).trim();
}

const gitDir = (root: string) => git("rev-parse --absolute-git-dir", root).trim();

afterEach(() => {
  for (const dir of dirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  dirs = [];
});

test("multi-sha paste applies oldest-first (order that content depends on)", async () => {
  const root = mkRepo();
  const base = commit(root, "f.txt", "base\n", "base");
  // Two dependent commits on a side branch: B appends onto A's line.
  git("checkout -q -b feature", root);
  const a = commit(root, "x.txt", "1\n", "add x=1");
  const b = commit(root, "x.txt", "1\n2\n", "append x=2");
  git("checkout -q main", root);
  git(`reset -q --hard ${base}`, root);

  // Oldest-first — what the controller passes after reversing the newest-first
  // buffer.
  const result = await cherryPickCommits(root, [a, b], { hasMerge: false });

  expect(result.outcome).toBe("clean");
  expect(fs.readFileSync(path.join(root, "x.txt"), "utf8")).toBe("1\n2\n");
  // Newest on top: B then A landed in order.
  expect(git("log -2 --format=%s", root).trim().split("\n")).toEqual(["append x=2", "add x=1"]);
});

test("an already-applied commit survives as an empty commit (--keep-redundant-commits)", async () => {
  const root = mkRepo();
  const one = commit(root, "a.txt", "one\n", "one");
  commit(root, "b.txt", "two\n", "two");
  const before = Number(git("rev-list --count HEAD", root).trim());

  // `one` (add a.txt=one) is already present — its patch is redundant.
  const result = await cherryPickCommits(root, [one], { hasMerge: false });

  expect(result.outcome).toBe("clean");
  expect(Number(git("rev-list --count HEAD", root).trim())).toBe(before + 1);
  // The kept commit changed nothing: its tree equals its parent's.
  expect(git("diff --name-only HEAD~1 HEAD", root).trim()).toBe("");
});

test("a merge commit in the set with -m1 applies the first-parent diff", async () => {
  const root = mkRepo();
  const base = commit(root, "f.txt", "base\n", "base");
  git("checkout -q -b topic", root);
  commit(root, "t.txt", "t\n", "add t");
  git("checkout -q main", root);
  commit(root, "m.txt", "m\n", "add m"); // the merge's FIRST parent
  git("merge -q --no-ff --no-edit topic", root);
  const merge = git("rev-parse HEAD", root).trim();

  // A fresh branch off base, then paste the merge with -m1.
  git(`checkout -q -b target ${base}`, root);
  const result = await cherryPickCommits(root, [merge], { hasMerge: true });

  expect(result.outcome).toBe("clean");
  // First-parent diff (m-side → merge) is topic's t.txt; m.txt (the first
  // parent's own change) is NOT part of that diff.
  expect(fs.existsSync(path.join(root, "t.txt"))).toBe(true);
  expect(fs.existsSync(path.join(root, "m.txt"))).toBe(false);
});

test("dirty tree: the change is stashed, the pick lands, the stash pops back", async () => {
  const root = mkRepo();
  const base = commit(root, "a.txt", "keep\n", "base");
  git("checkout -q -b feature", root);
  const feat = commit(root, "feat.txt", "new\n", "add feat");
  git("checkout -q main", root);
  git(`reset -q --hard ${base}`, root);

  // A dirty tracked file that the pick does NOT touch — pops back cleanly.
  fs.writeFileSync(path.join(root, "a.txt"), "keep\ndirty\n");

  const result = await cherryPickCommits(root, [feat], { hasMerge: false });

  expect(result.outcome).toBe("clean");
  expect(fs.existsSync(path.join(root, "feat.txt"))).toBe(true); // pick landed
  expect(fs.readFileSync(path.join(root, "a.txt"), "utf8")).toBe("keep\ndirty\n"); // restored
  expect(git("stash list", root).trim()).toBe(""); // popped, nothing stranded
});

test("pick conflict: CHERRY_PICK_HEAD is left, the stash survives, abort restores", async () => {
  const root = mkRepo();
  commit(root, "a.txt", "1\n", "base");
  commit(root, "b.txt", "b\n", "add b"); // a second tracked file to dirty
  git("checkout -q -b feature", root);
  const conflicting = commit(root, "a.txt", "feature\n", "a=feature");
  git("checkout -q main", root);
  commit(root, "a.txt", "main\n", "a=main"); // diverging change to the same file

  // Dirty a DIFFERENT tracked file so a stash is created but the pick still
  // conflicts on a.txt.
  fs.writeFileSync(path.join(root, "b.txt"), "b\ndirty\n");

  let threw = false;
  try {
    await cherryPickCommits(root, [conflicting], { hasMerge: false });
  } catch {
    threw = true;
  }

  expect(threw).toBe(true);
  expect(readRepoActivity(gitDir(root))).toBe("cherry-picking"); // marker file, not prose
  expect(git("stash list", root).trim()).not.toBe(""); // stash kept, not popped

  // Abort restores main's a.txt; the stash is still there for recovery.
  git("cherry-pick --abort", root);
  expect(fs.readFileSync(path.join(root, "a.txt"), "utf8")).toBe("main\n");
  expect(git("stash list", root).trim()).not.toBe("");
});

test("pop conflict: the picks land, the pop exits non-zero, the stash survives", async () => {
  const root = mkRepo();
  const base = commit(root, "a.txt", "line\n", "base");
  git("checkout -q -b feature", root);
  const feat = commit(root, "a.txt", "F-version\n", "a=F"); // rewrites the one line
  git("checkout -q main", root);
  git(`reset -q --hard ${base}`, root);

  // Dirty the SAME line the pick rewrites: the pick lands on a clean tree, then
  // reapplying the stash 3-way-conflicts on that line.
  fs.writeFileSync(path.join(root, "a.txt"), "dirty-version\n");

  const result = await cherryPickCommits(root, [feat], { hasMerge: false });

  expect(result.outcome).toBe("popConflict");
  expect(git("log -1 --format=%s", root).trim()).toBe("a=F"); // pick landed
  expect(git("stash list", root).trim()).not.toBe(""); // stash survives the failed pop
});
