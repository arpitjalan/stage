import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadWorktrees, worktreeForBranch, worktreeRemoveBlocker } from "./worktrees";

let root: string;
let extras: string[] = [];
const git = (args: string, cwd = root) => execSync(`git ${args}`, { cwd, encoding: "utf8" });

/** A sibling temp dir for linked worktrees, cleaned up with the repo. */
function claimDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  extras.push(dir);
  // git refuses `worktree add` into an existing dir; hand out a child path.
  return path.join(dir, "wt");
}

function commit(file: string, message: string) {
  fs.appendFileSync(path.join(root, file), "x\n");
  git("add -A");
  git(`commit -q -m ${JSON.stringify(message)}`);
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "stage-worktrees-test-"));
  git("init -q -b main");
  git("config user.email t@t");
  git("config user.name t");
  commit("f.txt", "base");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  for (const dir of extras) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  extras = [];
});

describe("loadWorktrees", () => {
  test("a lone main worktree lists itself as main and current", async () => {
    const worktrees = await loadWorktrees(root);
    expect(worktrees).toHaveLength(1);
    expect(worktrees[0]).toMatchObject({
      isMain: true,
      isCurrent: true,
      branch: "main",
      pathMissing: false,
    });
    expect(worktrees[0]!.head).toMatch(/^[0-9a-f]{40}$/);
  });

  test("a linked worktree carries its branch, name, and flags", async () => {
    git("branch side");
    const wtPath = claimDir("stage-wt-");
    git(`worktree add -q ${JSON.stringify(wtPath)} side`);

    const worktrees = await loadWorktrees(root);
    expect(worktrees).toHaveLength(2);
    const linked = worktrees.find((worktree) => !worktree.isMain)!;
    expect(linked).toMatchObject({
      branch: "side",
      name: "wt",
      isCurrent: false,
      pathMissing: false,
    });
    // Loaded FROM the linked worktree, current flips and main stays put.
    const fromLinked = await loadWorktrees(wtPath);
    expect(fromLinked.find((worktree) => worktree.isMain)!.isCurrent).toBe(false);
    expect(fromLinked.find((worktree) => !worktree.isMain)!.isCurrent).toBe(true);
  });

  test("a detached worktree has no branch; a vanished one is pathMissing", async () => {
    const detachedPath = claimDir("stage-wt-detached-");
    git(`worktree add -q --detach ${JSON.stringify(detachedPath)}`);
    const goingPath = claimDir("stage-wt-gone-");
    git("branch doomed");
    git(`worktree add -q ${JSON.stringify(goingPath)} doomed`);
    fs.rmSync(goingPath, { recursive: true, force: true });

    const worktrees = await loadWorktrees(root);
    const detached = worktrees.find((worktree) => worktree.path === fs.realpathSync(detachedPath));
    const gone = worktrees.find((worktree) => worktree.branch === "doomed");
    expect(detached?.branch).toBeUndefined();
    expect(detached?.pathMissing).toBe(false);
    expect(gone?.pathMissing).toBe(true);
  });

  test("a worktree paused mid-rebase still reports its branch (head-name recovery)", async () => {
    // Conflicting rebase inside the linked worktree: `worktree list` reports
    // it detached, but the guard must keep treating `side` as checked out.
    git("checkout -qb side");
    fs.writeFileSync(path.join(root, "conflict.txt"), "side\n");
    git("add -A");
    git("commit -q -m 'side version'");
    git("checkout -q main");
    fs.writeFileSync(path.join(root, "conflict.txt"), "main\n");
    git("add -A");
    git("commit -q -m 'main version'");
    const wtPath = claimDir("stage-wt-rebase-");
    git(`worktree add -q ${JSON.stringify(wtPath)} side`);
    expect(() => git("rebase main", wtPath)).toThrow(); // stops on the conflict

    const worktrees = await loadWorktrees(root);
    const rebasing = worktrees.find((worktree) => !worktree.isMain)!;
    expect(rebasing.branch).toBe("side");
  });

  test("the --apply rebase backend and bisect are recovered too", async () => {
    // rebase --apply writes rebase-apply/head-name (not rebase-merge/) —
    // review-caught; and a bisect records its branch in BISECT_START.
    git("checkout -qb apply-side");
    fs.writeFileSync(path.join(root, "conflict.txt"), "side\n");
    git("add -A");
    git("commit -q -m 'side version'");
    git("checkout -q main");
    fs.writeFileSync(path.join(root, "conflict.txt"), "main\n");
    git("add -A");
    git("commit -q -m 'main version'");
    const applyPath = claimDir("stage-wt-apply-");
    git(`worktree add -q ${JSON.stringify(applyPath)} apply-side`);
    expect(() => git("rebase --apply main", applyPath)).toThrow();

    git("branch bisect-side main");
    const bisectPath = claimDir("stage-wt-bisect-");
    git(`worktree add -q ${JSON.stringify(bisectPath)} bisect-side`);
    git("bisect start HEAD HEAD~1", bisectPath);

    const worktrees = await loadWorktrees(root);
    expect(worktrees.find((wt) => wt.branch === "apply-side")).toBeDefined();
    expect(worktrees.find((wt) => wt.branch === "bisect-side")).toBeDefined();
  });

  test("a bare main repo yields only its linked worktrees, none marked main", async () => {
    const bareDir = fs.mkdtempSync(path.join(os.tmpdir(), "stage-bare-main-"));
    extras.push(bareDir);
    git(`clone -q --bare . ${JSON.stringify(path.join(bareDir, "repo.git"))}`);
    const wtPath = path.join(bareDir, "wt");
    git(`worktree add -q ${JSON.stringify(wtPath)} main`, path.join(bareDir, "repo.git"));

    const worktrees = await loadWorktrees(wtPath);
    expect(worktrees).toHaveLength(1);
    expect(worktrees[0]).toMatchObject({ branch: "main", isMain: false, isCurrent: true });
  });

  test("worktreeForBranch finds the holder and misses everything else", async () => {
    git("branch side");
    const wtPath = claimDir("stage-wt-find-");
    git(`worktree add -q ${JSON.stringify(wtPath)} side`);
    const worktrees = await loadWorktrees(root);
    expect(worktreeForBranch("side", worktrees)?.isCurrent).toBe(false);
    expect(worktreeForBranch("main", worktrees)?.isCurrent).toBe(true);
    expect(worktreeForBranch("nope", worktrees)).toBeUndefined();
  });

  test("worktreeRemoveBlocker: clean/missing null; untracked/modified/staged dirty", async () => {
    git("branch fc");
    const wtPath = claimDir("stage-wt-force-");
    git(`worktree add -q ${JSON.stringify(wtPath)} fc`);
    const load = async () => (await loadWorktrees(root)).find((wt) => wt.branch === "fc")!;

    expect(await worktreeRemoveBlocker(await load())).toBeNull();
    fs.writeFileSync(path.join(wtPath, "new.txt"), "untracked\n");
    expect(await worktreeRemoveBlocker(await load())).toBe("dirty");
    fs.rmSync(path.join(wtPath, "new.txt"));
    fs.appendFileSync(path.join(wtPath, "f.txt"), "modified\n");
    expect(await worktreeRemoveBlocker(await load())).toBe("dirty");
    // Staged-only dirt (index differs, worktree clean vs index): still refuses.
    git("add -A", wtPath);
    expect(await worktreeRemoveBlocker(await load())).toBe("dirty");
    fs.rmSync(wtPath, { recursive: true, force: true });
    expect(await worktreeRemoveBlocker(await load())).toBeNull(); // plain remove suffices
  });

  test("worktreeRemoveBlocker: a populated submodule blocks a clean worktree", async () => {
    // Probed: status is CLEAN yet `worktree remove` refuses ("working trees
    // containing submodules cannot be moved or removed") — without this
    // detection such worktrees were un-removable from stage (review-caught).
    const innerDir = fs.mkdtempSync(path.join(os.tmpdir(), "stage-wt-inner-"));
    extras.push(innerDir);
    const inner = path.join(innerDir, "inner");
    execSync(
      `git init -q -b main ${JSON.stringify(inner)} && cd ${JSON.stringify(inner)} && git config user.email t@t && git config user.name t && echo i > f && git add -A && git commit -qm inner`,
      { shell: "/bin/sh" },
    );
    git(`-c protocol.file.allow=always submodule add -q ${JSON.stringify(inner)} sub`);
    git("commit -qm addsub");
    git("branch subwork");
    const wtPath = claimDir("stage-wt-sub-");
    git(`worktree add -q ${JSON.stringify(wtPath)} subwork`);
    const load = async () => (await loadWorktrees(root)).find((wt) => wt.branch === "subwork")!;

    // Uninitialized submodule (empty dir): plain remove works, no blocker.
    expect(await worktreeRemoveBlocker(await load())).toBeNull();
    execSync("git -c protocol.file.allow=always submodule update --init -q", { cwd: wtPath });
    expect(await worktreeRemoveBlocker(await load())).toBe("submodules");
    // And force genuinely unblocks it (the whole point of the detection).
    git(`worktree remove -f ${JSON.stringify(wtPath)}`);
  });

  test("current-first sort keeps main on top when current IS main", async () => {
    git("branch b1");
    git("branch b2");
    for (const branch of ["b1", "b2"]) {
      git(`worktree add -q ${JSON.stringify(claimDir(`stage-wt-${branch}-`))} ${branch}`);
    }
    const worktrees = await loadWorktrees(root);
    expect(worktrees[0]!.isMain).toBe(true);
    expect(worktrees[0]!.isCurrent).toBe(true);
  });

  test("PIN: renaming a branch checked out in another worktree is allowed by git", async () => {
    // Documents why rename carries NO worktree guard: git updates the other
    // worktree's HEAD symref itself. If a git release changes this, the guard
    // decision must be revisited — this test is the tripwire.
    git("branch side");
    const wtPath = claimDir("stage-wt-rename-");
    git(`worktree add -q ${JSON.stringify(wtPath)} side`);
    git("branch -m side renamed");
    expect(git("branch --show-current", wtPath).trim()).toBe("renamed");
  });
});
