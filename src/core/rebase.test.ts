import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runGit, runGitText } from "./gitRunner";
import {
  amendIntoCommit,
  autosquashFixups,
  continueOperation,
  createFixupCommit,
  moveCommit,
} from "./mutations";
import { readRebaseStop, readRepoActivity } from "./repo";
import {
  PlanError,
  planAutosquash,
  planBranchRebase,
  planCommitRebase,
  planFromEntries,
  planMoveCommit,
  planRangeRebase,
  planRebaseRange,
  renderInteractiveTodo,
  runInteractivePlan,
  runTodoRebase,
} from "./rebase";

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

describe("range edits via planned rebase (multi-select)", () => {
  // Panel order = newest first, which is how the controller passes shas.
  test("drop range removes the whole span in ONE rebase", async () => {
    await commitFile("a.txt", "a\n", "add a");
    const b = await commitFile("b.txt", "b\n", "add b");
    const c = await commitFile("c.txt", "c\n", "add c");
    await commitFile("d.txt", "d\n", "add d");

    const plan = await planRangeRebase(root, [c, b], "drop");
    if ("error" in plan) throw new Error(plan.error);
    await runTodoRebase(root, plan);

    expect(await subjects()).toEqual(["add a", "add d"]);
    expect(fs.existsSync(path.join(root, "b.txt"))).toBe(false);
    expect(fs.existsSync(path.join(root, "c.txt"))).toBe(false);
    expect(fs.existsSync(path.join(root, "d.txt"))).toBe(true);
  });

  test("drop tolerates a NON-adjacent set (a filtered panel selects gaps)", async () => {
    await commitFile("a.txt", "a\n", "add a");
    const b = await commitFile("b.txt", "b\n", "add b");
    await commitFile("c.txt", "c\n", "add c");
    const d = await commitFile("d.txt", "d\n", "add d");

    const plan = await planRangeRebase(root, [d, b], "drop");
    if ("error" in plan) throw new Error(plan.error);
    await runTodoRebase(root, plan);

    expect(await subjects()).toEqual(["add a", "add c"]);
  });

  test("squash range melds the span into the commit below it", async () => {
    await commitFile("a.txt", "a\n", "add a");
    await commitFile("b.txt", "b\n", "add b");
    const c = await commitFile("c.txt", "c\n", "add c");
    const d = await commitFile("d.txt", "d\n", "add d");

    const plan = await planRangeRebase(root, [d, c], "squash");
    if ("error" in plan) throw new Error(plan.error);
    await runTodoRebase(root, plan);

    expect(await subjects()).toEqual(["add a", "add b"]);
    // Content survives; the combined message keeps every subject.
    expect(fs.existsSync(path.join(root, "d.txt"))).toBe(true);
    const message = await runGitText(["log", "-1", "--format=%B"], { cwd: root });
    expect(message).toContain("add b");
    expect(message).toContain("add c");
    expect(message).toContain("add d");
  });

  test("fixup range keeps only the below-commit's message", async () => {
    await commitFile("a.txt", "a\n", "add a");
    await commitFile("b.txt", "b\n", "add b");
    const c = await commitFile("c.txt", "c\n", "add c");
    const d = await commitFile("d.txt", "d\n", "add d");

    const plan = await planRangeRebase(root, [d, c], "fixup");
    if ("error" in plan) throw new Error(plan.error);
    await runTodoRebase(root, plan);

    expect(await subjects()).toEqual(["add a", "add b"]);
    const message = (await runGitText(["log", "-1", "--format=%B"], { cwd: root })).trim();
    expect(message).toBe("add b");
    expect(fs.existsSync(path.join(root, "d.txt"))).toBe(true);
  });

  test("squash refuses a non-adjacent selection instead of melding wrongly", async () => {
    await commitFile("a.txt", "a\n", "add a");
    const b = await commitFile("b.txt", "b\n", "add b");
    await commitFile("c.txt", "c\n", "add c");
    const d = await commitFile("d.txt", "d\n", "add d");

    const plan = await planRangeRebase(root, [d, b], "squash");
    expect("error" in plan && plan.error).toContain("adjacent");
    expect(await subjects()).toEqual(["add a", "add b", "add c", "add d"]);
  });

  test("a mis-ordered sha list fails honestly instead of rebasing the wrong span", async () => {
    await commitFile("a.txt", "a\n", "add a");
    const b = await commitFile("b.txt", "b\n", "add b");
    const c = await commitFile("c.txt", "c\n", "add c");
    await commitFile("d.txt", "d\n", "add d");

    // Oldest-first (wrong): the computed base sits ABOVE c, so c falls
    // outside the replay range and the plan must refuse.
    const plan = await planRangeRebase(root, [b, c], "drop");
    expect("error" in plan && plan.error).toContain("not a range");
  });

  test("a mis-ordered SQUASH refuses too — the grandparent base gave it headroom", async () => {
    await commitFile("a.txt", "a\n", "add a");
    await commitFile("b.txt", "b\n", "add b");
    const c = await commitFile("c.txt", "c\n", "add c");
    const d = await commitFile("d.txt", "d\n", "add d");

    // Reversed pair: both shas sit inside the squash replay range (base =
    // grandparent), so the membership check alone would pass — and the todo
    // would START with `squash`, which git refuses mid-rebase, leaving the
    // repo detached in an in-progress rebase instead of untouched.
    const plan = await planRangeRebase(root, [c, d], "squash");
    expect("error" in plan && plan.error).toContain("newest-first");
    expect(await subjects()).toEqual(["add a", "add b", "add c", "add d"]);
    expect(fs.existsSync(path.join(root, ".git", "rebase-merge"))).toBe(false);
  });

  test("dropping EVERY commit refuses instead of minting a phantom empty root", async () => {
    const a = await commitFile("a.txt", "a\n", "add a");
    const b = await commitFile("b.txt", "b\n", "add b");

    // git's --root rebase with zero picks exits 0 having created an empty,
    // message-less root commit — junk history reported as success.
    const plan = await planRangeRebase(root, [b, a], "drop");
    expect("error" in plan && plan.error).toContain("every commit");
    expect(await subjects()).toEqual(["add a", "add b"]);
  });

  test("a drop range reaching the root commit rebases --root", async () => {
    const a = await commitFile("a.txt", "a\n", "add a");
    const b = await commitFile("b.txt", "b\n", "add b");
    await commitFile("c.txt", "c\n", "add c");

    const plan = await planRangeRebase(root, [b, a], "drop");
    if ("error" in plan) throw new Error(plan.error);
    expect(plan.baseArgs).toEqual(["--root"]);
    await runTodoRebase(root, plan);
    expect(await subjects()).toEqual(["add c"]);
  });

  test("squashing a span whose below-commit is the root works", async () => {
    const a = await commitFile("a.txt", "a\n", "add a");
    const b = await commitFile("b.txt", "b\n", "add b");

    const plan = await planRangeRebase(root, [b], "squash");
    if ("error" in plan) throw new Error(plan.error);
    await runTodoRebase(root, plan);
    expect(await subjects()).toHaveLength(1);
    const message = await runGitText(["log", "-1", "--format=%B"], { cwd: root });
    expect(message).toContain("add a");
    expect(message).toContain("add b");
    expect(a).toBeTruthy();
  });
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

describe("interactive plan execution", () => {
  function isRebasing() {
    return fs.existsSync(path.join(root, ".git", "rebase-merge"));
  }
  const gitDir = () => path.join(root, ".git");

  test("planRebaseRange spans from the selected commit to HEAD, newest first", async () => {
    await commitFile("a.txt", "a\n", "A");
    const from = await commitFile("b.txt", "b\n", "B");
    await commitFile("c.txt", "c\n", "C");

    const plan = await planRebaseRange(root, from);
    if ("error" in plan) throw new Error(plan.error);
    expect(plan.commits.map((commit) => commit.subject)).toEqual(["C", "B"]); // newest first
    expect(plan.baseArgs).toEqual([
      (await runGitText(["rev-parse", from + "^"], { cwd: root })).trim(),
    ]);
    // A (below the selection) is out of the plan.
    expect(plan.commits.some((commit) => commit.subject === "A")).toBe(false);
  });

  test("planRebaseRange uses --root when the selection is the root commit", async () => {
    const root0 = await commitFile("a.txt", "a\n", "A");
    await commitFile("b.txt", "b\n", "B");

    const plan = await planRebaseRange(root, root0);
    if ("error" in plan) throw new Error(plan.error);
    expect(plan.baseArgs).toEqual(["--root"]);
    expect(plan.commits.map((commit) => commit.subject)).toEqual(["B", "A"]);
  });

  test("planRebaseRange refuses a merge target and a merge inside the range", async () => {
    await commitFile("a.txt", "a\n", "A");
    const below = await commitFile("b.txt", "b\n", "B");
    await git(["checkout", "-qb", "side", "HEAD~1"]);
    await commitFile("s.txt", "s\n", "side");
    await git(["checkout", "-q", "main"]);
    await git(["merge", "--no-edit", "-q", "side"]);
    const mergeSha = (await runGitText(["rev-parse", "HEAD"], { cwd: root })).trim();

    expect("error" in (await planRebaseRange(root, mergeSha))).toBe(true); // target is a merge
    expect("error" in (await planRebaseRange(root, below))).toBe(true); // merge above the range
  });

  test("planFromEntries reverses display rows into git-todo order", () => {
    const plan = planFromEntries(
      ["base"],
      [
        { action: "reword", sha: "ccc", message: "top" },
        { action: "pick", sha: "bbb" },
        { action: "drop", sha: "aaa" },
      ],
    );
    expect(plan).toEqual({
      baseArgs: ["base"],
      steps: [
        { action: "drop", sha: "aaa" },
        { action: "pick", sha: "bbb" },
        { action: "reword", sha: "ccc", message: "top" },
      ],
    });
  });

  test("renderInteractiveTodo emits pick+exec-amend for rewords, plain lines otherwise", () => {
    const todo = renderInteractiveTodo(
      [
        { action: "pick", sha: "aaaaaaa" },
        { action: "reword", sha: "bbbbbbb", message: "x" },
        { action: "squash", sha: "ccccccc" },
        { action: "reword", sha: "ddddddd", message: "y" },
        { action: "drop", sha: "eeeeeee" },
      ],
      (index) => `/msgs/msg-${index}`,
    );
    expect(todo).toBe(
      [
        "pick aaaaaaa",
        "pick bbbbbbb",
        "exec git commit --amend --no-verify --allow-empty -F '/msgs/msg-0'",
        "squash ccccccc",
        "pick ddddddd",
        "exec git commit --amend --no-verify --allow-empty -F '/msgs/msg-1'",
        "drop eeeeeee",
        "",
      ].join("\n"),
    );
  });

  test("rewording an empty commit lands the message (--allow-empty, no stall)", async () => {
    const base = await commitFile("base.txt", "base\n", "base");
    await git(["commit", "--allow-empty", "-qm", "empty one"]);
    const empty = (await runGitText(["rev-parse", "HEAD"], { cwd: root })).trim();
    const c = await commitFile("c.txt", "c\n", "C");

    await runInteractivePlan(root, {
      baseArgs: [base],
      steps: [
        { action: "reword", sha: empty, message: "reworded empty" },
        { action: "pick", sha: c },
      ],
    });

    expect(isRebasing()).toBe(false); // did NOT stall on the empty amend
    expect(await subjects()).toEqual(["base", "reworded empty", "C"]);
    // The reworded commit is still empty (no tree change).
    const changed = await runGitText(["show", "--format=", "--name-only", "HEAD^"], { cwd: root });
    expect(changed.trim()).toBe("");
  });

  test("an edit step stops the rebase for amending; readRebaseStop reports it", async () => {
    const base = await commitFile("base.txt", "base\n", "base");
    const b = await commitFile("b.txt", "b\n", "B");
    const c = await commitFile("c.txt", "c\n", "C");

    // edit B stops the rebase at B (exit 0, still rebasing), before C.
    await runInteractivePlan(root, {
      baseArgs: [base],
      steps: [
        { action: "edit", sha: b },
        { action: "pick", sha: c },
      ],
    });
    expect(isRebasing()).toBe(true);
    const stop = readRebaseStop(gitDir());
    expect(stop.editing).toBe(true);
    expect(stop.sha).toBe(b);

    // Amend B's content (the point of edit), then continue.
    fs.writeFileSync(path.join(root, "b.txt"), "b amended\n");
    await git(["add", "b.txt"]);
    await git(["commit", "--amend", "--no-edit", "-q"]);
    await continueOperation(root, "rebasing");

    expect(readRepoActivity(gitDir())).toBe("normal");
    expect(await subjects()).toEqual(["base", "B", "C"]);
    expect(fs.readFileSync(path.join(root, "b.txt"), "utf8")).toBe("b amended\n");
  });

  test("a reword AFTER an edit stop survives (files not cleaned at the stop)", async () => {
    const base = await commitFile("base.txt", "base\n", "base");
    const b = await commitFile("b.txt", "b\n", "B");
    const c = await commitFile("c.txt", "c\n", "C");

    // Edit B (stops, exit 0), then reword C later — its message file must NOT
    // be cleaned at the edit stop, or the reword exec fails on --continue.
    await runInteractivePlan(root, {
      baseArgs: [base],
      steps: [
        { action: "edit", sha: b },
        { action: "reword", sha: c, message: "C reworded" },
      ],
    });
    expect(readRebaseStop(gitDir()).editing).toBe(true);

    // Continue without amending; the reword exec runs and finds its message.
    await continueOperation(root, "rebasing");
    expect(readRepoActivity(gitDir())).toBe("normal");
    expect(await subjects()).toEqual(["base", "B", "C reworded"]);
  });

  test("readRebaseStop reports a conflict stop as not-editing", async () => {
    const base = await commitFile("f.txt", "0\n", "base");
    await commitFile("f.txt", "a\n", "A");
    const b = await commitFile("f.txt", "b\n", "B");

    await runInteractivePlan(root, { baseArgs: [base], steps: [{ action: "pick", sha: b }] }).catch(
      () => undefined,
    );
    expect(isRebasing()).toBe(true);
    expect(readRebaseStop(gitDir()).editing).toBe(false); // conflict, no `amend` marker
  });

  test("a conflicted EDIT is never an amend stop — not even after staging the fix", async () => {
    const base = await commitFile("f.txt", "0\n", "base");
    const a = await commitFile("f.txt", "a\n", "A");
    const b = await commitFile("f.txt", "b\n", "B");

    // drop A, edit B → B's edit-pick conflicts (git writes `edit` to done but
    // NOT the `amend` marker, since it never cleanly parked to amend B).
    await runInteractivePlan(root, {
      baseArgs: [base],
      steps: [
        { action: "drop", sha: a },
        { action: "edit", sha: b },
      ],
    }).catch(() => undefined);
    expect(isRebasing()).toBe(true);
    expect(readRebaseStop(gitDir()).editing).toBe(false); // conflicted, unresolved

    // Resolve + stage: HEAD is still the parent, no `amend` marker — editing
    // must STAY false (the round-one banner bug was it flipping true here).
    fs.writeFileSync(path.join(root, "f.txt"), "resolved\n");
    await git(["add", "f.txt"]);
    expect(readRebaseStop(gitDir()).editing).toBe(false);
  });

  test("refuses to start a plan while a rebase is already in progress", async () => {
    const base = await commitFile("f.txt", "0\n", "base");
    await commitFile("f.txt", "a\n", "A");
    const b = await commitFile("f.txt", "b\n", "B");

    // Pick B onto base (dropping A) conflicts and pauses.
    await runInteractivePlan(root, { baseArgs: [base], steps: [{ action: "pick", sha: b }] }).catch(
      () => undefined,
    );
    expect(isRebasing()).toBe(true);

    // A second plan must refuse BEFORE touching anything, not clobber state.
    const error = await runInteractivePlan(root, {
      baseArgs: [base],
      steps: [{ action: "reword", sha: b, message: "would clobber" }],
    }).then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("already in progress");
  });

  test("a clean multi-action plan reorders, drops, and rewords in one pass", async () => {
    const base = await commitFile("base.txt", "base\n", "base");
    const a = await commitFile("a.txt", "a\n", "A");
    const b = await commitFile("b.txt", "b\n", "B");
    const c = await commitFile("c.txt", "c\n", "C");

    await runInteractivePlan(root, {
      baseArgs: [base],
      steps: [
        { action: "pick", sha: b }, // reordered ahead of A
        { action: "drop", sha: a },
        { action: "reword", sha: c, message: "C reworded" },
      ],
    });

    expect(await subjects()).toEqual(["base", "B", "C reworded"]);
    expect(fs.existsSync(path.join(root, "a.txt"))).toBe(false); // dropped
    expect(fs.existsSync(path.join(root, "b.txt"))).toBe(true);
  });

  test("no-reword plans never create the message dir", async () => {
    const base = await commitFile("base.txt", "base\n", "base");
    const a = await commitFile("a.txt", "a\n", "A");
    const b = await commitFile("b.txt", "b\n", "B");

    await runInteractivePlan(root, {
      baseArgs: [base],
      steps: [
        { action: "pick", sha: b },
        { action: "pick", sha: a },
      ],
    });

    expect(await subjects()).toEqual(["base", "B", "A"]);
    expect(fs.existsSync(path.join(root, ".git", "stage-rebase-msgs"))).toBe(false);
  });

  test("two rewords each get their own message; content is verbatim (not shell-eval'd)", async () => {
    const base = await commitFile("base.txt", "base\n", "base");
    const a = await commitFile("a.txt", "a\n", "A");
    const b = await commitFile("b.txt", "b\n", "B");

    await runInteractivePlan(root, {
      baseArgs: [base],
      steps: [
        { action: "reword", sha: a, message: "A new\n\nbody with `backticks` and $(danger)" },
        { action: "reword", sha: b, message: "B new" },
      ],
    });

    expect(await subjects()).toEqual(["base", "A new", "B new"]);
    // The message rode a file (-F), never a shell command line: metachars survive.
    const bodyA = await runGitText(["log", "--format=%b", "-1", "HEAD^"], { cwd: root });
    expect(bodyA.trim()).toBe("body with `backticks` and $(danger)");
  });

  // THE acceptance test for the durable-message mechanism: a reword that only
  // executes AFTER a conflict pause + continue must still land its message.
  test("a reword survives a conflict pause earlier in the plan", async () => {
    const base = await commitFile("f.txt", "0\n", "base");
    await commitFile("f.txt", "a\n", "A"); // A: line → a
    const b = await commitFile("f.txt", "b\n", "B"); // B: line → b (parent A)
    const c = await commitFile("g.txt", "c\n", "C original"); // independent file

    // Pick B onto base (dropping A): a 3-way merge of a→0 (base) vs a→b (B)
    // conflicts, pausing BEFORE the reword of C later in the todo.
    let threw = false;
    try {
      await runInteractivePlan(root, {
        baseArgs: [base],
        steps: [
          { action: "pick", sha: b },
          { action: "reword", sha: c, message: "C reworded\n\nsurvived the pause" },
        ],
      });
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    expect(isRebasing()).toBe(true);

    // Resolve and continue exactly as the app does (continueOperation).
    fs.writeFileSync(path.join(root, "f.txt"), "b\n");
    await git(["add", "f.txt"]);
    await continueOperation(root, "rebasing");

    expect(isRebasing()).toBe(false);
    expect(await subjects()).toEqual(["base", "B", "C reworded"]);
    // The message the exec applied on --continue — the whole point.
    const body = await runGitText(["log", "--format=%b", "-1", "HEAD"], { cwd: root });
    expect(body.trim()).toBe("survived the pause");
    // Message dir is left for the next plan's clean-on-start (no orphan check
    // in the app; a fresh plan reclaims it).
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

describe("create-fixup + autosquash (F/S)", () => {
  test("createFixupCommit commits the staged changes as fixup! <target subject>", async () => {
    await commitFile("a.txt", "a\n", "base");
    const target = await commitFile("b.txt", "b\n", "target work");
    await commitFile("c.txt", "c\n", "tip");
    fs.writeFileSync(path.join(root, "b.txt"), "b fixed\n");
    await git(["add", "b.txt"]);

    await createFixupCommit(root, target);

    const subject = (await runGitText(["log", "-1", "--format=%s"], { cwd: root })).trim();
    expect(subject).toBe("fixup! target work");
    const committed = await runGitText(["show", "HEAD:b.txt"], { cwd: root });
    expect(committed).toBe("b fixed\n");
    const status = await runGitText(["status", "--porcelain"], { cwd: root });
    expect(status.trim()).toBe("");
  });

  test("autosquashFixups melds the fixup into its target, content and all", async () => {
    await commitFile("a.txt", "a\n", "base");
    const target = await commitFile("b.txt", "b\n", "target work");
    await commitFile("c.txt", "c\n", "tip");
    fs.writeFileSync(path.join(root, "b.txt"), "b fixed\n");
    await git(["add", "b.txt"]);
    await git(["commit", "-qm", "fixup! target work"]);

    await autosquashFixups(root, target);

    expect(await subjects()).toEqual(["base", "target work", "tip"]);
    // The fix lives inside the TARGET commit's tree, not just at HEAD.
    const inTarget = await runGitText(["show", "HEAD^:b.txt"], { cwd: root });
    expect(inTarget).toBe("b fixed\n");
    // The target's message survived the meld untouched.
    const message = (await runGitText(["log", "--format=%B", "-1", "HEAD^"], { cwd: root })).trim();
    expect(message).toBe("target work");
  });

  test("squash! commits keep their message appended (GIT_EDITOR accepts the combine)", async () => {
    const target = await commitFile("a.txt", "a\n", "target work");
    fs.writeFileSync(path.join(root, "a.txt"), "a more\n");
    await git(["add", "a.txt"]);
    await git(["commit", "-qm", "squash! target work\n\nextra detail"]);

    await autosquashFixups(root, target);

    expect(await subjects()).toEqual(["target work"]);
    const message = await runGitText(["log", "--format=%B", "-1"], { cwd: root });
    expect(message).toContain("extra detail");
  });

  test("a fixup whose target sits BELOW the base survives as a plain pick", async () => {
    await commitFile("a.txt", "a\n", "below work");
    const selected = await commitFile("b.txt", "b\n", "selected");
    // Targets "below work", which is OUTSIDE selected^..HEAD — git autosquash
    // leaves an unmatched fixup! in place rather than guessing.
    fs.writeFileSync(path.join(root, "a.txt"), "a fixed\n");
    await git(["add", "a.txt"]);
    await git(["commit", "-qm", "fixup! below work"]);
    fs.writeFileSync(path.join(root, "b.txt"), "b fixed\n");
    await git(["add", "b.txt"]);
    await git(["commit", "-qm", "fixup! selected"]);

    await autosquashFixups(root, selected);

    expect(await subjects()).toEqual(["below work", "selected", "fixup! below work"]);
  });

  test("selecting the root commit plans against --root", async () => {
    const rootCommit = await commitFile("a.txt", "a\n", "root work");
    fs.writeFileSync(path.join(root, "a.txt"), "a fixed\n");
    await git(["add", "a.txt"]);
    await git(["commit", "-qm", "fixup! root work"]);

    const plan = await planAutosquash(root, rootCommit);
    if ("error" in plan) throw new Error(plan.error);
    expect(plan.baseArgs).toEqual(["--root"]);
    expect(plan.fixupCount).toBe(1);

    await autosquashFixups(root, rootCommit);
    expect(await subjects()).toEqual(["root work"]);
    expect(fs.readFileSync(path.join(root, "a.txt"), "utf8")).toBe("a fixed\n");
  });

  test("a conflicting autosquash pauses as a rebase; continue completes the meld", async () => {
    await commitFile("f.txt", "l1\nl2\nl3\n", "base");
    const target = await commitFile("f.txt", "l1\nBRANCH\nl3\n", "target work");
    await commitFile("f.txt", "l1\nTIP\nl3\n", "tip");
    // The fixup rewrites the line tip also edited, so transplanting it back
    // over tip conflicts at the MELD step (merge base = tip), and the chosen
    // resolution conflicts again when tip itself replays — the pause →
    // continue contract is exercised twice.
    fs.writeFileSync(path.join(root, "f.txt"), "l1\nFIX\nl3\n");
    await git(["add", "f.txt"]);
    await git(["commit", "-qm", "fixup! target work"]);

    const error = await autosquashFixups(root, target).then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(PlanError);
    expect(readRepoActivity(path.join(root, ".git"))).toBe("rebasing");

    // Resolve the meld with the fixup's content and continue exactly as the
    // app does (continueOperation) — tip's replay then pauses again.
    fs.writeFileSync(path.join(root, "f.txt"), "l1\nFIX\nl3\n");
    await git(["add", "f.txt"]);
    const secondPause = await continueOperation(root, "rebasing").then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(secondPause).toBeInstanceOf(Error);
    expect(readRepoActivity(path.join(root, ".git"))).toBe("rebasing");

    fs.writeFileSync(path.join(root, "f.txt"), "l1\nMERGED\nl3\n");
    await git(["add", "f.txt"]);
    await continueOperation(root, "rebasing");
    expect(readRepoActivity(path.join(root, ".git"))).toBe("normal");
    expect(await subjects()).toEqual(["base", "target work", "tip"]);
    // The meld landed inside the target; tip carries the final resolution.
    const inTarget = await runGitText(["show", "HEAD^:f.txt"], { cwd: root });
    expect(inTarget).toBe("l1\nFIX\nl3\n");
    expect(fs.readFileSync(path.join(root, "f.txt"), "utf8")).toBe("l1\nMERGED\nl3\n");
  });

  test("createFixupCommit runs commit hooks (unlike amend-into's plumbing commit)", async () => {
    const target = await commitFile("a.txt", "a\n", "target work");
    const sentinel = path.join(root, ".git", "hook-ran");
    fs.writeFileSync(
      path.join(root, ".git", "hooks", "pre-commit"),
      `#!/bin/sh\ntouch ${JSON.stringify(sentinel)}\n`,
      { mode: 0o755 },
    );
    fs.writeFileSync(path.join(root, "a.txt"), "a fixed\n");
    await git(["add", "a.txt"]);

    await createFixupCommit(root, target);

    // The deliberate contrast with amendIntoCommit (--no-verify): this commit
    // PERSISTS, so hooks must see it — "harmonizing" the two would regress here.
    expect(fs.existsSync(sentinel)).toBe(true);
    const subject = (await runGitText(["log", "-1", "--format=%s"], { cwd: root })).trim();
    expect(subject).toBe("fixup! target work");
  });

  test("amend! commits REPLACE the target's message (fixup -C, no editor)", async () => {
    const target = await commitFile("a.txt", "a\n", "target work");
    fs.writeFileSync(path.join(root, "a.txt"), "a more\n");
    await git(["add", "a.txt"]);
    // Hand-built amend! (what `commit --fixup=amend:` makes without its editor
    // stop): body = the replacement message.
    await git(["commit", "-qm", "amend! target work\n\nreplaced subject\n\nreplaced body"]);

    await autosquashFixups(root, target);

    expect(await subjects()).toEqual(["replaced subject"]);
    const message = (await runGitText(["log", "--format=%B", "-1"], { cwd: root })).trim();
    expect(message).toBe("replaced subject\n\nreplaced body");
    expect(fs.readFileSync(path.join(root, "a.txt"), "utf8")).toBe("a more\n");
  });

  test("refusals: no fixups, merge in range, off-branch commit — repo untouched", async () => {
    await commitFile("a.txt", "a\n", "base");
    const clean = await commitFile("b.txt", "b\n", "no fixups above me");
    const noFixups = await planAutosquash(root, clean);
    expect(noFixups).toEqual({ error: "no fixup! commits above the selected commit" });

    // The mutation surfaces the same refusal as a PlanError, leaving history alone.
    const before = await subjects();
    const error = await autosquashFixups(root, clean).then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(PlanError);
    expect(await subjects()).toEqual(before);

    // A merge above the selection refuses (a flat replay would linearize it).
    await git(["checkout", "-qb", "side", "HEAD~1"]);
    await commitFile("s.txt", "s\n", "side work");
    await git(["checkout", "-q", "main"]);
    await git(["merge", "--no-edit", "-q", "side"]);
    await git(["commit", "-qm", "fixup! base", "--allow-empty"]);
    const merged = await planAutosquash(root, clean);
    expect(merged).toEqual({ error: "the range contains a merge commit — not supported yet" });

    // A commit not on the current branch refuses.
    await git(["checkout", "-q", "side"]);
    const offBranch = await planAutosquash(root, clean);
    expect(offBranch).toEqual({ error: "commit is not on the current branch" });
  });
});

describe("planBranchRebase (the rebase menu's interactive planner)", () => {
  test("plans target..HEAD as a flat pick list with baseArgs [target]", async () => {
    const base = await commitFile("base.txt", "base\n", "base");
    await git(["branch", "target"]); // target stays at the base
    await git(["checkout", "-qb", "feature"]);
    const c1 = await commitFile("c1.txt", "c1\n", "C1");
    const c2 = await commitFile("c2.txt", "c2\n", "C2");

    const plan = await planBranchRebase(root, "target");
    if ("error" in plan) throw new Error(plan.error);
    // The target is a branch NAME, spread verbatim into baseArgs; commits are
    // newest first (the editor's display order), everything above the target.
    expect(plan.baseArgs).toEqual(["target"]);
    expect(plan.commits).toEqual([
      { sha: c2, subject: "C2" },
      { sha: c1, subject: "C1" },
    ]);
    expect(base).toBeTruthy();
  });

  test("fromBase makes an EXCLUSIVE --onto range (fromBase itself is not replayed)", async () => {
    await commitFile("base.txt", "base\n", "base");
    await git(["branch", "target"]);
    await git(["checkout", "-qb", "feature"]);
    const c1 = await commitFile("c1.txt", "c1\n", "C1");
    const c2 = await commitFile("c2.txt", "c2\n", "C2");

    const plan = await planBranchRebase(root, "target", c1);
    if ("error" in plan) throw new Error(plan.error);
    // C1 is the boundary, so only C2 replays; baseArgs carry --onto so
    // runTodoRebase transplants onto target.
    expect(plan.baseArgs).toEqual(["--onto", "target", c1]);
    expect(plan.commits).toEqual([{ sha: c2, subject: "C2" }]);
  });

  test("refuses a merge commit anywhere in the range (a flat todo would linearize it)", async () => {
    await commitFile("base.txt", "base\n", "base");
    await git(["branch", "target"]);
    await git(["checkout", "-qb", "feature"]);
    await commitFile("f.txt", "f\n", "F1");
    await git(["checkout", "-qb", "side", "feature~1"]); // fork from the base
    await commitFile("s.txt", "s\n", "S1");
    await git(["checkout", "-q", "feature"]);
    await git(["merge", "--no-edit", "-q", "side"]); // real merge (diverged)

    const plan = await planBranchRebase(root, "target");
    expect(plan).toEqual({ error: "the range contains a merge commit — not supported yet" });
  });

  test("an empty range is refused so no caller runs a pointless rebase", async () => {
    await commitFile("base.txt", "base\n", "base");
    await git(["branch", "target"]); // HEAD (main) already sits at target
    const plan = await planBranchRebase(root, "target");
    expect("error" in plan && plan.error).toContain("nothing to rebase");
  });
});

describe("move a commit up/down (moveUp/moveDown)", () => {
  /** Build A-B-C-D (A oldest/root, D newest/HEAD), each touching its own file
   *  so a reorder is conflict-free; returns the four shas by name. */
  async function seedABCD() {
    const a = await commitFile("a.txt", "a\n", "add a");
    const b = await commitFile("b.txt", "b\n", "add b");
    const c = await commitFile("c.txt", "c\n", "add c");
    const d = await commitFile("d.txt", "d\n", "add d");
    return { a, b, c, d };
  }

  test("up swaps the target toward HEAD (C up → C D B A)", async () => {
    const { c } = await seedABCD();
    const plan = await planMoveCommit(root, c, "up");
    if ("error" in plan) throw new Error(plan.error);
    await runTodoRebase(root, plan);
    // subjects() is oldest-first, so newest-first C D B A reads A B D C here.
    expect(await subjects()).toEqual(["add a", "add b", "add d", "add c"]);
    // Every commit's file survives the reorder.
    for (const file of ["a.txt", "b.txt", "c.txt", "d.txt"]) {
      expect(fs.existsSync(path.join(root, file))).toBe(true);
    }
  });

  test("down swaps the target away from HEAD (C down → D B C A)", async () => {
    const { c } = await seedABCD();
    const plan = await planMoveCommit(root, c, "down");
    if ("error" in plan) throw new Error(plan.error);
    await runTodoRebase(root, plan);
    // newest-first D B C A → oldest-first A C B D.
    expect(await subjects()).toEqual(["add a", "add c", "add b", "add d"]);
  });

  test("the two ends of history refuse", async () => {
    const { a, d } = await seedABCD();
    expect(await planMoveCommit(root, d, "up")).toEqual({ error: "already the newest commit" });
    expect(await planMoveCommit(root, a, "down")).toEqual({ error: "already the oldest commit" });
    expect(await subjects()).toEqual(["add a", "add b", "add c", "add d"]); // untouched
  });

  test("moving the root commit UP is legal (rebases --root)", async () => {
    const { a } = await seedABCD();
    const plan = await planMoveCommit(root, a, "up");
    if ("error" in plan) throw new Error(plan.error);
    expect(plan.baseArgs).toEqual(["--root"]);
    await runTodoRebase(root, plan);
    // newest-first D C A B → oldest-first B A C D.
    expect(await subjects()).toEqual(["add b", "add a", "add c", "add d"]);
  });

  test("refuses a merge target and a merge above the target", async () => {
    await commitFile("a.txt", "a\n", "add a");
    const belowMerge = await commitFile("b.txt", "b\n", "add b");
    await git(["checkout", "-qb", "side", "HEAD~1"]);
    await commitFile("s.txt", "s\n", "side work");
    await git(["checkout", "-q", "main"]);
    await git(["merge", "--no-edit", "-q", "side"]);
    const mergeSha = (await runGitText(["rev-parse", "HEAD"], { cwd: root })).trim();

    expect("error" in (await planMoveCommit(root, mergeSha, "down"))).toBe(true); // target is a merge
    expect("error" in (await planMoveCommit(root, belowMerge, "up"))).toBe(true); // merge above
  });

  test("a sha off the current branch refuses", async () => {
    await commitFile("a.txt", "a\n", "add a");
    await git(["checkout", "-qb", "side"]);
    const offBranch = await commitFile("s.txt", "s\n", "side only");
    await git(["checkout", "-q", "main"]);

    const plan = await planMoveCommit(root, offBranch, "up");
    expect(plan).toEqual({ error: "commit is not on the current branch" });
  });

  test("a conflicting reorder pauses the rebase; abort restores the original order", async () => {
    await commitFile("f.txt", "0\n", "base");
    // Two adjacent commits editing the SAME line — swapping them conflicts.
    const first = await commitFile("f.txt", "a\n", "edit to a");
    await commitFile("f.txt", "b\n", "edit to b");

    const error = await moveCommit(root, first, "up").then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(PlanError); // a real replay conflict, not a refusal
    expect(fs.existsSync(path.join(root, ".git", "rebase-merge"))).toBe(true);

    await git(["rebase", "--abort"]);
    expect(await subjects()).toEqual(["base", "edit to a", "edit to b"]);
  });

  test("a dirty worktree survives the move (autostash round-trip)", async () => {
    const { c } = await seedABCD();
    fs.writeFileSync(path.join(root, "a.txt"), "a dirty\n"); // unstaged edit, untouched file

    await moveCommit(root, c, "up");

    expect(await subjects()).toEqual(["add a", "add b", "add d", "add c"]);
    expect(fs.readFileSync(path.join(root, "a.txt"), "utf8")).toBe("a dirty\n"); // restored
  });
});
