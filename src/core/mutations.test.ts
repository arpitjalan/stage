import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { commitMessage, isBranchMerged, isPushRejection, push } from "./mutations";

let dir: string;
let root: string;
let remote: string;
const git = (args: string, cwd = root) => execSync(`git ${args}`, { cwd, encoding: "utf8" });

function commit(message: string, cwd = root) {
  fs.appendFileSync(path.join(cwd, "f.txt"), `${message}\n`);
  git("add -A", cwd);
  git(`commit -qm "${message}"`, cwd);
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "stage-mutations-test-"));
  root = path.join(dir, "work");
  remote = path.join(dir, "remote.git");
  fs.mkdirSync(root);
  // -b main: without it the bare remote's HEAD follows the machine's
  // init.defaultBranch (master on CI runners), and `git log HEAD` there
  // resolves a nonexistent ref after we push main.
  execSync(`git init -q -b main --bare ${JSON.stringify(remote)}`);
  git("init -q -b main");
  git("config user.email t@t");
  git("config user.name t");
  git(`remote add origin ${JSON.stringify(remote)}`);
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("push against a real remote", () => {
  test("first push publishes with upstream; remote receives the commit", async () => {
    commit("first");
    await push(root, "main", { hasUpstream: false });
    expect(git("log --format=%s -1", remote)).toContain("first");
  });

  test("a non-fast-forward rejection is detected from porcelain output, not prose", async () => {
    commit("first");
    await push(root, "main", { hasUpstream: false });

    // Diverge the remote via a second clone.
    const other = path.join(dir, "other");
    execSync(`git clone -q ${JSON.stringify(remote)} ${JSON.stringify(other)}`);
    git("config user.email o@o", other);
    git("config user.name o", other);
    commit("remote work", other);
    git("push -q", other);

    commit("local work");
    let rejection: unknown = null;
    try {
      await push(root, "main", { hasUpstream: true });
    } catch (error) {
      rejection = error;
    }
    expect(rejection).not.toBeNull();
    expect(isPushRejection(rejection)).toBe(true);

    // force-with-lease resolves it (the confirm flow's action).
    git("fetch -q origin");
    await push(root, "main", { hasUpstream: true, forceWithLease: true });
    expect(git("log --format=%s -1", remote)).toContain("local work");
  });
});

describe("commitMessage error contract", () => {
  test("missing ref (unborn HEAD) is an empty prefill; real messages round-trip", async () => {
    // Fresh repo, no commits: exit 128 is the ONE swallowed case.
    expect(await commitMessage(root, "HEAD")).toBe("");
    commit("real subject");
    expect(await commitMessage(root, "HEAD")).toContain("real subject");
  });
});

describe("isBranchMerged (locale-independent unmerged detection)", () => {
  test("true for merged, false for unmerged branches", async () => {
    commit("base");
    git("branch merged-branch");
    git("checkout -qb unmerged-branch");
    commit("diverging work");
    git("checkout -q main");

    expect(await isBranchMerged(root, "merged-branch")).toBe(true);
    expect(await isBranchMerged(root, "unmerged-branch")).toBe(false);
  });

  test("an unborn HEAD degrades to 'unmerged' instead of throwing", async () => {
    commit("base");
    git("branch keep");
    git("checkout -q --orphan empty");
    expect(await isBranchMerged(root, "keep")).toBe(false);
  });
});
