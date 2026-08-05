import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadCommits } from "./commits";
import {
  loadCommitPatch,
  loadCommitPatchText,
  loadDiffBetween,
  loadRevSliceDiff,
  loadRevStats,
  loadStashPatch,
  newDiffViewBudget,
} from "./diffs";
import { checkedRev, GitRefError, revArgs } from "./gitRunner";
import {
  commitMessage,
  deleteBranch,
  deleteTag,
  rebaseBranch,
  setUpstream,
  unsetUpstream,
} from "./mutations";
import { planBranchRebase } from "./rebase";
import { countCommitsAbove } from "./branches";
import { loadCommitDetails } from "./commits";

/**
 * A ref named `--output=<path>` reaches git as an OPTION and writes git's
 * output there. Every rev-taking core read is driven against one; the
 * assertion is the security property itself, that git wrote no file. A new
 * rev-taking export belongs in this table.
 */

let root: string;
let mark: string;
let hostile: string;

const git = (args: string[], cwd = root) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "stage-hostile-ref-"));
  // Outside the repo: a payload inside it could be mistaken for repo content.
  mark = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "stage-hostile-mark-")), "PWNED");
  hostile = `--output=${mark}`;

  git(["init", "-q", "--initial-branch=main", "."]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(root, "a.txt"), "one\n");
  git(["add", "a.txt"]);
  git(["commit", "-qm", "one"]);
  fs.writeFileSync(path.join(root, "a.txt"), "two\n");
  git(["commit", "-qam", "two"]);
  // `stash show` only reaches option parsing with an entry to show.
  fs.writeFileSync(path.join(root, "a.txt"), "three\n");
  git(["stash", "-q"]);
  // The delivery vector: git tag/branch REFUSE this name, update-ref does not.
  git(["update-ref", `refs/tags/${hostile}`, "HEAD"]);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(path.dirname(mark), { recursive: true, force: true });
});

/**
 * Whether git wrote ANYTHING to the dedicated payload dir. Not `existsSync
 * (mark)`: a composed rev (`${base}...${rev}`) lands the dash mid-argument, so
 * git writes `<mark>...HEAD` and an exact-name check silently passes.
 */
const wrotePayload = () => fs.readdirSync(path.dirname(mark)).length > 0;

describe("a hostile ref name cannot reach a git rev slot", () => {
  const budget = () => newDiffViewBudget();

  const cases: { name: string; run: () => Promise<unknown> }[] = [
    {
      name: "loadDiffBetween (from)",
      run: () => loadDiffBetween(root, hostile, "HEAD", false, budget()),
    },
    {
      name: "loadDiffBetween (to)",
      run: () => loadDiffBetween(root, "HEAD", hostile, false, budget()),
    },
    {
      name: "loadDiffBetween (reversed)",
      run: () => loadDiffBetween(root, "HEAD", hostile, true, budget()),
    },
    { name: "loadRevStats (rev, commit lens)", run: () => loadRevStats(root, hostile) },
    { name: "loadRevStats (base, branch lens)", run: () => loadRevStats(root, "HEAD", hostile) },
    {
      name: "loadRevSliceDiff (rev, commit lens)",
      run: () => loadRevSliceDiff(root, hostile, undefined, ".", budget()),
    },
    {
      name: "loadRevSliceDiff (base, branch lens)",
      run: () => loadRevSliceDiff(root, "HEAD", hostile, ".", budget()),
    },
    { name: "loadCommitPatch", run: () => loadCommitPatch(root, hostile, budget()) },
    { name: "loadCommitPatchText", run: () => loadCommitPatchText(root, hostile) },
    { name: "loadStashPatch", run: () => loadStashPatch(root, hostile, budget()) },
    { name: "loadCommits", run: () => loadCommits(root, hostile) },
    { name: "loadCommitDetails", run: () => loadCommitDetails(root, hostile) },
    { name: "countCommitsAbove", run: () => countCommitsAbove(root, hostile) },
    { name: "commitMessage", run: () => commitMessage(root, hostile) },
    { name: "planBranchRebase", run: () => planBranchRebase(root, hostile) },
    // rebaseBranch is absent on purpose: `git rebase` has no --output, so this
    // payload proves nothing there. Its real vector is --exec, tested below.
  ];

  for (const { name, run } of cases) {
    test(`${name} writes no file`, async () => {
      // Some paths swallow a bad rev by design (an undecorated tree); the
      // security property holds either way, so only the payload is asserted.
      await run().catch(() => undefined);
      expect(wrotePayload()).toBe(false);
    });
  }
});

describe("the refusal itself", () => {
  test("revArgs rejects a leading-dash rev in any position", () => {
    expect(() => revArgs(hostile)).toThrow(GitRefError);
    expect(() => revArgs("HEAD", hostile)).toThrow(GitRefError);
  });

  test("revArgs guards present revs behind --end-of-options", () => {
    expect(revArgs("main", "HEAD")).toEqual(["--end-of-options", "main", "HEAD"]);
  });

  // git < 2.24 has no --end-of-options, so a path-only call must stay clean.
  test("revArgs emits nothing when no rev is present", () => {
    expect(revArgs()).toEqual([]);
    expect(revArgs(undefined, "")).toEqual([]);
  });

  test("checkedRev passes a normal rev through and rejects a hostile one", () => {
    expect(checkedRev("refs/heads/main")).toBe("refs/heads/main");
    expect(() => checkedRev(hostile)).toThrow(GitRefError);
  });

  // --end-of-options must actually neutralize the payload, not just sit there:
  // this is the layer that would still hold if a refusal were ever bypassed.
  test("--end-of-options neutralizes the payload against real git", () => {
    execFileSync("git", ["diff", ...revArgs("HEAD"), "--"], { cwd: root, stdio: "ignore" });
    expect(wrotePayload()).toBe(false);

    // The same call WITHOUT the guard is what the bug was — proves the fixture
    // is genuinely hostile rather than the payload being unreachable here.
    execFileSync("git", ["diff", hostile, "--"], { cwd: root, stdio: "ignore" });
    expect(wrotePayload()).toBe(true);
  });
});

/**
 * The severe one: `git rebase` has --exec, which runs its value through a
 * shell, so a hostile branch name is CODE EXECUTION rather than a file write.
 * Ref names cannot contain spaces, but `$IFS` needs none.
 */
describe("rebase cannot be turned into code execution", () => {
  test("rebaseBranch refuses an --exec= branch name", async () => {
    // The exec only fires once the todo list has a commit to rebase, which
    // needs an upstream the branch is ahead of — without it git exits before
    // parsing revs and the case would pass for the wrong reason.
    const remote = fs.mkdtempSync(path.join(os.tmpdir(), "stage-hostile-remote-"));
    git(["init", "-q", "--bare", remote]);
    git(["remote", "add", "origin", remote]);
    git(["push", "-q", "-u", "origin", "main"]);
    fs.writeFileSync(path.join(root, "a.txt"), "ahead\n");
    git(["commit", "-qam", "ahead of upstream"]);

    const exec = `--exec=touch$IFS${mark}`;
    git(["update-ref", `refs/heads/${exec}`, "HEAD"]);
    await rebaseBranch(root, exec).catch(() => undefined);

    expect(wrotePayload()).toBe(false);
    fs.rmSync(remote, { recursive: true, force: true });
  });
});

describe("a hostile ref stays removable", () => {
  test("deleteTag removes a leading-dash tag", async () => {
    await deleteTag(root, hostile);
    expect(git(["tag", "-l"]).trim()).toBe("");
  });

  test("deleteBranch removes a leading-dash branch", async () => {
    git(["update-ref", `refs/heads/${hostile}`, "HEAD"]);
    await deleteBranch(root, hostile, { force: true });
    expect(git(["branch", "--format=%(refname:short)"])).not.toContain(hostile);
  });

  /**
   * Same rule, upstream side: the branch NAME is a name, not a rev, so `--` is
   * what keeps a hostile branch settable. Without it git 2.50 answers "unknown
   * option `output=…'" — measured, which is why this is a stays-manageable test
   * and not a refusal one.
   */
  test("setUpstream/unsetUpstream work on a leading-dash branch", async () => {
    const remote = fs.mkdtempSync(path.join(os.tmpdir(), "stage-hostile-remote-"));
    git(["init", "-q", "--bare", remote]);
    git(["remote", "add", "origin", remote]);
    git(["push", "-q", "origin", "main"]);
    git(["update-ref", `refs/heads/${hostile}`, "HEAD"]);

    // Asserted through config rather than `@{u}`: every rev-parse form that
    // survives a leading-dash ref echoes its own separator as a first line, so
    // the config keys set-upstream-to writes are the unambiguous reading.
    const tracking = () => ({
      remote: git(["config", "--get", `branch.${hostile}.remote`]).trim(),
      merge: git(["config", "--get", `branch.${hostile}.merge`]).trim(),
    });

    await setUpstream(root, hostile, "origin/main");
    expect(tracking()).toEqual({ remote: "origin", merge: "refs/heads/main" });
    expect(wrotePayload()).toBe(false);

    await unsetUpstream(root, hostile);
    // `config --get` exits 1 on a missing key, so this throwing IS the assertion.
    expect(() => tracking()).toThrow();
    expect(wrotePayload()).toBe(false);

    fs.rmSync(remote, { recursive: true, force: true });
  });
});
