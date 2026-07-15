import { afterEach, beforeEach, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadBranches } from "./branches";

let root: string;
const git = (args: string) => execSync(`git ${args}`, { cwd: root, encoding: "utf8" });

function commit(subject: string) {
  fs.appendFileSync(path.join(root, "f.txt"), `${subject}\n`);
  git("add -A");
  git(`commit -qm "${subject}"`);
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "stage-branches-test-"));
  git("init -q -b main");
  git("config user.email t@t");
  git("config user.name t");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

test("exactly the checked-out branch is head, and nothing is detached", async () => {
  commit("base");
  git("branch other");

  const branches = await loadBranches(root);

  expect(branches.filter((branch) => branch.isHead).map((branch) => branch.name)).toEqual(["main"]);
  expect(branches.every((branch) => branch.detached === undefined)).toBe(true);
});

test("a detached HEAD gets a synthetic row first, labelled with the short sha", async () => {
  commit("base");
  const short = git("rev-parse --short HEAD").trim();
  git("checkout -q --detach HEAD");

  const branches = await loadBranches(root);

  expect(branches[0]).toMatchObject({ name: short, isHead: true, detached: true });
  // The real branches are still listed, none of them claiming to be HEAD.
  expect(branches.slice(1).map((branch) => branch.name)).toEqual(["main"]);
  expect(branches.slice(1).every((branch) => !branch.isHead)).toBe(true);
});

test("detached at a tag is labelled with the tag, as git labels it itself", async () => {
  commit("base");
  git("tag v1.0");
  git("checkout -q --detach v1.0");

  expect((await loadBranches(root))[0]?.name).toBe("v1.0");
});

test("an unborn HEAD in a fresh repo yields no branches and no synthetic row", async () => {
  expect(await loadBranches(root)).toEqual([]);
});

test("an orphan branch alongside real branches is NOT reported as detached", async () => {
  // The case a bare "no ref reported HEAD" test gets wrong: for-each-ref lists
  // main with no "*", because HEAD is on `empty` — a branch with no commit yet,
  // not a detached HEAD.
  commit("base");
  git("checkout -q --orphan empty");

  const branches = await loadBranches(root);

  expect(branches.some((branch) => branch.detached)).toBe(false);
  expect(branches.map((branch) => branch.name)).toEqual(["main"]);
});

test("a paused rebase reports its detached HEAD", async () => {
  commit("base");
  git("checkout -qb feature");
  commit("feature work");
  git("checkout -q main");
  commit("conflicting work");
  // The replay conflicts and pauses, which is what detaches HEAD — the state
  // being documented here. git prints its conflict hints to stderr regardless.
  try {
    git("rebase main feature 2>/dev/null");
  } catch {
    // Expected: a conflicted rebase exits nonzero and stays paused.
  }

  expect((await loadBranches(root))[0]?.detached).toBe(true);
});
