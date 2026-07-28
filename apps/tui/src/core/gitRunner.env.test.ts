/**
 * Golden tests for the inherited git-location clear, against two REAL repos.
 * The bug it exists for is a split brain, not a failure: cwd keeps naming one
 * repository while the inherited variable serves another's refs, objects or
 * index — so every assertion here reads git's own answer, never the variable.
 */

import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { clearInheritedGitLocation, runGitText } from "./gitRunner";
import { stageAll } from "./mutations";
import { detectRepo } from "./repo";

let base: string;
let repoA: string;
let repoB: string;

function makeRepo(dir: string, subject: string) {
  fs.mkdirSync(dir);
  const git = (args: string) => Bun.spawnSync(["git", ...args.split(" ")], { cwd: dir });
  git("init -q -b main");
  git("config user.email test@example.com");
  git("config user.name Test");
  git("config commit.gpgsign false");
  fs.writeFileSync(path.join(dir, "seed.txt"), `${subject}\n`);
  Bun.spawnSync(["git", "add", "-A"], { cwd: dir });
  Bun.spawnSync(["git", "commit", "-qm", subject], { cwd: dir });
}

beforeAll(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "stage-gitenv-test-"));
  repoA = path.join(base, "repo-a");
  repoB = path.join(base, "repo-b");
  makeRepo(repoA, "repo A history");
  makeRepo(repoB, "repo B history");
});

afterAll(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

test("an inherited GIT_DIR no longer splits the work tree from the history", async () => {
  process.env["GIT_DIR"] = path.join(repoA, ".git");
  try {
    // The split brain itself, pinned: cwd wins the work tree, GIT_DIR wins the
    // refs and objects, and nothing anywhere reports a problem.
    expect((await detectRepo(repoB))?.root).toBe(fs.realpathSync(repoB));
    expect((await runGitText(["log", "--format=%s", "-1"], { cwd: repoB })).trim()).toBe(
      "repo A history",
    );

    clearInheritedGitLocation();

    expect((await detectRepo(repoB))?.root).toBe(fs.realpathSync(repoB));
    expect((await runGitText(["log", "--format=%s", "-1"], { cwd: repoB })).trim()).toBe(
      "repo B history",
    );
  } finally {
    delete process.env["GIT_DIR"];
  }
});

test("an inherited GIT_INDEX_FILE cannot swallow a staging write", async () => {
  const scratchIndex = path.join(base, "scratch-index");
  process.env["GIT_INDEX_FILE"] = scratchIndex;
  try {
    clearInheritedGitLocation();
    fs.writeFileSync(path.join(repoB, "added.txt"), "staged content\n");
    await stageAll(repoB);
    // Still set, git would have CREATED the scratch index and left the repo's
    // own index untouched — the pre-commit-hook launch, silently staging into
    // git's temporary index.
    expect(fs.existsSync(scratchIndex)).toBe(false);
    expect((await runGitText(["diff", "--cached", "--name-only"], { cwd: repoB })).trim()).toBe(
      "added.txt",
    );
  } finally {
    delete process.env["GIT_INDEX_FILE"];
    Bun.spawnSync(["git", "reset", "-q"], { cwd: repoB });
    fs.rmSync(path.join(repoB, "added.txt"), { force: true });
    fs.rmSync(scratchIndex, { force: true });
  }
});

test("an inherited GIT_WORK_TREE cannot re-point the work tree at another repo", async () => {
  process.env["GIT_WORK_TREE"] = repoA;
  try {
    // repoA's files against repoB's HEAD: every path reads as modified or
    // deleted, and `a` then a commit would wipe repoB's tree.
    expect((await runGitText(["status", "--porcelain=v2"], { cwd: repoB })).trim()).not.toBe("");

    expect(clearInheritedGitLocation()).toContain("GIT_WORK_TREE");

    expect((await runGitText(["status", "--porcelain=v2"], { cwd: repoB })).trim()).toBe("");
  } finally {
    delete process.env["GIT_WORK_TREE"];
  }
});

test("an inherited object/common dir cannot serve another repo's storage", async () => {
  const emptyObjects = path.join(base, "scratch-objects");
  fs.mkdirSync(emptyObjects, { recursive: true });
  for (const [name, value] of [
    ["GIT_OBJECT_DIRECTORY", emptyObjects],
    ["GIT_COMMON_DIR", path.join(repoA, ".git")],
  ] as const) {
    process.env[name] = value;
    try {
      // Loud rather than silent for these two — but still a session that cannot
      // read its own history, so they belong in the cleared set.
      let failed = false;
      await runGitText(["log", "--format=%s", "-1"], { cwd: repoB }).catch(() => {
        failed = true;
      });
      expect(failed).toBe(true);

      expect(clearInheritedGitLocation()).toContain(name);

      expect((await runGitText(["log", "--format=%s", "-1"], { cwd: repoB })).trim()).toBe(
        "repo B history",
      );
    } finally {
      delete process.env[name];
    }
  }
});

test("an identity variable survives — the clear is not a blanket wipe", async () => {
  process.env["GIT_AUTHOR_NAME"] = "Inherited Author";
  process.env["GIT_AUTHOR_EMAIL"] = "inherited@example.com";
  try {
    clearInheritedGitLocation();
    fs.writeFileSync(path.join(repoA, "authored.txt"), "who wrote this\n");
    Bun.spawnSync(["git", "add", "-A"], { cwd: repoA });
    await runGitText(["commit", "-qm", "authored"], { cwd: repoA });
    expect((await runGitText(["log", "--format=%an", "-1"], { cwd: repoA })).trim()).toBe(
      "Inherited Author",
    );
  } finally {
    delete process.env["GIT_AUTHOR_NAME"];
    delete process.env["GIT_AUTHOR_EMAIL"];
  }
});
