import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runGit, runGitText } from "./gitRunner";
import { amendIntoCommit } from "./mutations";
import { PlanError, planCommitRebase, runTodoRebase } from "./rebase";

let root: string;

async function git(args: string[]) {
  return runGit(args, { cwd: root });
}

async function commitFile(name: string, content: string, message: string) {
  fs.writeFileSync(path.join(root, name), content);
  await git(["add", "-A"]);
  await git(["commit", "-qm", message]);
  return (await runGitText(["rev-parse", "HEAD"], { cwd: root })).trim();
}

async function subjects() {
  const raw = await runGitText(["log", "--format=%s", "--reverse"], { cwd: root });
  return raw.split("\n").filter(Boolean);
}

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "chunk-rebase-test-"));
  await git(["init", "-q", "-b", "main"]);
  await git(["config", "user.email", "test@example.com"]);
  await git(["config", "user.name", "Test"]);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("history edits via planned rebase", () => {
  test("drop removes exactly the target commit", async () => {
    await commitFile("a.txt", "a\n", "add a");
    const dropTarget = await commitFile("b.txt", "b\n", "add b");
    await commitFile("c.txt", "c\n", "add c");

    const plan = await planCommitRebase(root, dropTarget, "drop");
    if ("error" in plan) throw new Error(plan.error);
    await runTodoRebase(root, plan);

    expect(await subjects()).toEqual(["add a", "add c"]);
    expect(fs.existsSync(path.join(root, "b.txt"))).toBe(false);
    expect(fs.existsSync(path.join(root, "c.txt"))).toBe(true);
  });

  test("reword rewrites one message anywhere in the branch", async () => {
    await commitFile("a.txt", "a\n", "add a");
    const target = await commitFile("b.txt", "b\n", "add b");
    await commitFile("c.txt", "c\n", "add c");

    const plan = await planCommitRebase(root, target, "reword");
    if ("error" in plan) throw new Error(plan.error);
    await runTodoRebase(root, plan, { message: "add b, reworded\n\nwith a body" });

    expect(await subjects()).toEqual(["add a", "add b, reworded", "add c"]);
    const body = await runGitText(["log", "--format=%b", "-1", "HEAD^"], { cwd: root });
    expect(body.trim()).toBe("with a body");
  });

  test("fixup melds a commit into its parent keeping the parent's message", async () => {
    await commitFile("a.txt", "a\n", "add a");
    await commitFile("b.txt", "b1\n", "add b");
    const fixupTarget = await commitFile("b.txt", "b2\n", "fixup b");

    const plan = await planCommitRebase(root, fixupTarget, "fixup");
    if ("error" in plan) throw new Error(plan.error);
    await runTodoRebase(root, plan);

    expect(await subjects()).toEqual(["add a", "add b"]);
    expect(fs.readFileSync(path.join(root, "b.txt"), "utf8")).toBe("b2\n");
  });

  test("squash keeps both messages", async () => {
    await commitFile("a.txt", "a\n", "add a");
    await commitFile("b.txt", "b1\n", "add b");
    const squashTarget = await commitFile("b.txt", "b2\n", "more b");

    const plan = await planCommitRebase(root, squashTarget, "squash");
    if ("error" in plan) throw new Error(plan.error);
    await runTodoRebase(root, plan);

    expect(await subjects()).toEqual(["add a", "add b"]);
    const message = await runGitText(["log", "--format=%B", "-1"], { cwd: root });
    expect(message).toContain("add b");
    expect(message).toContain("more b");
  });

  test("reword works on the root commit via --root", async () => {
    const rootCommit = await commitFile("a.txt", "a\n", "add a");
    await commitFile("b.txt", "b\n", "add b");

    const plan = await planCommitRebase(root, rootCommit, "reword");
    if ("error" in plan) throw new Error(plan.error);
    expect(plan.baseArgs).toEqual(["--root"]);
    await runTodoRebase(root, plan, { message: "the very first commit" });

    expect(await subjects()).toEqual(["the very first commit", "add b"]);
  });

  test("refuses to squash the root commit", async () => {
    const rootCommit = await commitFile("a.txt", "a\n", "add a");
    await commitFile("b.txt", "b\n", "add b");

    const plan = await planCommitRebase(root, rootCommit, "fixup");
    expect("error" in plan).toBe(true);
  });

  test("refuses to edit a merge commit or rebase over merges", async () => {
    await commitFile("a.txt", "a\n", "add a");
    const belowMerge = await commitFile("b.txt", "b\n", "add b");
    await git(["checkout", "-qb", "side", "HEAD~1"]);
    await commitFile("s.txt", "s\n", "side work");
    await git(["checkout", "-q", "main"]);
    await git(["merge", "--no-edit", "-q", "side"]);
    const mergeSha = (await runGitText(["rev-parse", "HEAD"], { cwd: root })).trim();

    const editMerge = await planCommitRebase(root, mergeSha, "reword");
    expect("error" in editMerge).toBe(true);

    const overMerge = await planCommitRebase(root, belowMerge, "reword");
    expect("error" in overMerge).toBe(true);
  });

  test("autostash lets edits run over a dirty working tree", async () => {
    await commitFile("a.txt", "a\n", "add a");
    const target = await commitFile("b.txt", "b\n", "add b");
    await commitFile("c.txt", "c\n", "add c");
    fs.writeFileSync(path.join(root, "a.txt"), "a dirty\n"); // unstaged edit

    const plan = await planCommitRebase(root, target, "reword");
    if ("error" in plan) throw new Error(plan.error);
    await runTodoRebase(root, plan, { message: "add b v2" });

    expect(await subjects()).toEqual(["add a", "add b v2", "add c"]);
    expect(fs.readFileSync(path.join(root, "a.txt"), "utf8")).toBe("a dirty\n"); // restored
  });
});

describe("amend staged changes into an arbitrary commit", () => {
  test("staged changes land in the target commit; history shape is preserved", async () => {
    await commitFile("a.txt", "a\n", "add a");
    const target = await commitFile("b.txt", "b\n", "add b");
    await commitFile("c.txt", "c\n", "add c");
    fs.writeFileSync(path.join(root, "b.txt"), "b amended\n");
    await git(["add", "b.txt"]);

    await amendIntoCommit(root, target);

    // Same subjects, same order, no fixup! commit left behind.
    expect(await subjects()).toEqual(["add a", "add b", "add c"]);
    // The change is IN the middle commit's tree, not just the final one.
    const treeContent = await runGitText(["show", "HEAD^:b.txt"], { cwd: root });
    expect(treeContent).toBe("b amended\n");
    // Index and worktree are clean afterwards.
    const status = await runGitText(["status", "--porcelain"], { cwd: root });
    expect(status.trim()).toBe("");
  });

  test("amending into HEAD works and keeps HEAD's message", async () => {
    await commitFile("a.txt", "a\n", "add a");
    const head = await commitFile("b.txt", "b\n", "add b");
    fs.writeFileSync(path.join(root, "b.txt"), "b more\n");
    await git(["add", "b.txt"]);

    await amendIntoCommit(root, head);

    expect(await subjects()).toEqual(["add a", "add b"]);
    expect(fs.readFileSync(path.join(root, "b.txt"), "utf8")).toBe("b more\n");
  });

  test("works on the root commit via --root", async () => {
    const rootCommit = await commitFile("a.txt", "a\n", "add a");
    await commitFile("b.txt", "b\n", "add b");
    fs.writeFileSync(path.join(root, "a.txt"), "a amended\n");
    await git(["add", "a.txt"]);

    await amendIntoCommit(root, rootCommit);

    expect(await subjects()).toEqual(["add a", "add b"]);
    const rootTree = await runGitText(["show", "HEAD^:a.txt"], { cwd: root });
    expect(rootTree).toBe("a amended\n");
  });

  test("targets by sha even when the replay range holds a duplicate subject", async () => {
    // The target (root "tweak") and another "tweak" are BOTH in the replay
    // range. The sha-addressed todo pins the fixup to the right one — no
    // dependence on subject matching of any kind.
    const first = await commitFile("a.txt", "a\n", "tweak");
    await commitFile("b.txt", "b\n", "tweak");
    await commitFile("c.txt", "c\n", "add c");
    fs.writeFileSync(path.join(root, "a.txt"), "a amended\n");
    await git(["add", "a.txt"]);

    await amendIntoCommit(root, first);

    expect(await subjects()).toEqual(["tweak", "tweak", "add c"]);
    // Root "tweak" carries the amendment; the second "tweak" is untouched.
    const firstTweak = await runGitText(["show", "HEAD~2:a.txt"], { cwd: root });
    expect(firstTweak).toBe("a amended\n");
    const secondTweak = await runGitText(["show", "HEAD^:b.txt"], { cwd: root });
    expect(secondTweak).toBe("b\n");
  });

  test("a later commit made empty by the amendment survives instead of stalling", async () => {
    // "three" reverted "two", so staging y again and amending it into "one"
    // makes "two" (x→y) empty during the replay — its change already sits in
    // the amended "one". Without --empty=keep the rebase halts demanding
    // --skip, which the UI can only misread as a conflict.
    const target = await commitFile("a.txt", "x\n", "one");
    await commitFile("a.txt", "y\n", "two");
    await commitFile("a.txt", "x\n", "three");
    fs.writeFileSync(path.join(root, "a.txt"), "y\n");
    await git(["add", "a.txt"]);

    await amendIntoCommit(root, target);

    // Shape + messages kept; "two" is now an empty commit, not a stall.
    expect(await subjects()).toEqual(["one", "two", "three"]);
    const amendedTarget = await runGitText(["show", "HEAD~2:a.txt"], { cwd: root });
    expect(amendedTarget).toBe("y\n");
    const emptied = await runGitText(["show", "--format=", "--name-only", "HEAD^"], { cwd: root });
    expect(emptied.trim()).toBe("");
    const status = await runGitText(["status", "--porcelain"], { cwd: root });
    expect(status.trim()).toBe("");
  });

  test("a failing pre-commit hook cannot break the internal fixup commit", async () => {
    await commitFile("a.txt", "a\n", "add a");
    const target = await commitFile("b.txt", "b\n", "add b");
    fs.writeFileSync(path.join(root, "b.txt"), "b amended\n");
    await git(["add", "b.txt"]);
    const hookPath = path.join(root, ".git", "hooks", "pre-commit");
    fs.writeFileSync(hookPath, "#!/bin/sh\nexit 1\n");
    fs.chmodSync(hookPath, 0o755);

    await amendIntoCommit(root, target);

    expect(await subjects()).toEqual(["add a", "add b"]);
    const amended = await runGitText(["show", "HEAD:b.txt"], { cwd: root });
    expect(amended).toBe("b amended\n");
  });

  test("a refused plan (merge target) leaves the repository untouched", async () => {
    await commitFile("a.txt", "a\n", "add a");
    await git(["checkout", "-qb", "side", "HEAD"]);
    await commitFile("s.txt", "s\n", "side work");
    await git(["checkout", "-q", "main"]);
    await commitFile("m.txt", "m\n", "main work");
    await git(["merge", "--no-edit", "-q", "side"]);
    const mergeSha = (await runGitText(["rev-parse", "HEAD"], { cwd: root })).trim();
    fs.writeFileSync(path.join(root, "a.txt"), "a staged\n");
    await git(["add", "a.txt"]);

    const error = await amendIntoCommit(root, mergeSha).then(
      () => null,
      (thrown: unknown) => thrown,
    );
    // A refused plan is a PlanError (domain rule), never a fabricated GitError.
    expect(error).toBeInstanceOf(PlanError);
    expect((error as Error).message).toContain("merge");

    // No fixup commit created, staged changes still staged.
    const log = await runGitText(["log", "--format=%s", "-1"], { cwd: root });
    expect(log).not.toContain("fixup!");
    const status = await runGitText(["status", "--porcelain"], { cwd: root });
    expect(status.trim()).toBe("M  a.txt");
  });
});
