import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runGit, runGitText } from "./gitRunner";
import { planCommitRebase, runTodoRebase } from "./rebase";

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
  root = fs.mkdtempSync(path.join(os.tmpdir(), "stage-rebase-test-"));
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
