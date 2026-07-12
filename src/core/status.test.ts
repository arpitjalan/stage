import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadStatus, sortStatusEntries } from "./status";

let root: string;
const git = (args: string) => execSync(`git ${args}`, { cwd: root, encoding: "utf8" });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "chunk-status-test-"));
  git("init -q -b main");
  git("config user.email t@t");
  git("config user.name t");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("loadStatus against real git", () => {
  test("classifies staged, unstaged, and untracked entries with stats", async () => {
    fs.writeFileSync(path.join(root, "a.txt"), "one\ntwo\n");
    git("add -A");
    git('commit -qm "base"');
    fs.appendFileSync(path.join(root, "a.txt"), "three\n"); // unstaged
    fs.writeFileSync(path.join(root, "b.txt"), "new\n");
    git("add b.txt"); // staged add
    fs.writeFileSync(path.join(root, "c.txt"), "untracked\nlines\n");

    const status = await loadStatus(root);
    const byPath = new Map(status.entries.map((entry) => [entry.path, entry]));
    expect(byPath.get("a.txt")).toMatchObject({ index: ".", worktree: "M" });
    expect(byPath.get("b.txt")).toMatchObject({ index: "A", worktree: "." });
    expect(byPath.get("c.txt")).toMatchObject({ isUntracked: true });
    expect(status.statsByPath.get("a.txt")).toMatchObject({ additions: 1 });
    expect(status.statsByPath.get("c.txt")).toMatchObject({ additions: 2 }); // line count
    expect(status.branch.head).toBe("main");
    // Real git output must never drop records; nonzero here means the parser
    // and git's porcelain v2 disagree about a record shape.
    expect(status.droppedRecords).toBe(0);
  });

  test("filenames containing a tab keep their sidebar stats (numstat split fix)", async () => {
    const weird = "has\ttab.txt";
    fs.writeFileSync(path.join(root, weird), "x\n");
    git("add -A");
    git('commit -qm "base"');
    fs.appendFileSync(path.join(root, weird), "y\nz\n");

    const status = await loadStatus(root);
    expect(status.statsByPath.get(weird)).toMatchObject({ additions: 2 });
  });

  test("unmerged entries surface as isUnmerged and sort first", async () => {
    fs.writeFileSync(path.join(root, "f.txt"), "base\n");
    git("add -A");
    git('commit -qm "base"');
    git("checkout -qb side");
    fs.writeFileSync(path.join(root, "f.txt"), "side\n");
    git('commit -qam "side"');
    git("checkout -q main");
    fs.writeFileSync(path.join(root, "f.txt"), "main\n");
    git('commit -qam "main"');
    try {
      git("merge side");
    } catch {
      // expected conflict
    }
    fs.writeFileSync(path.join(root, "zz.txt"), "untracked\n");

    const status = await loadStatus(root);
    const sorted = sortStatusEntries(status.entries);
    expect(sorted[0]).toMatchObject({ path: "f.txt", isUnmerged: true });
    expect(sorted[sorted.length - 1]).toMatchObject({ path: "zz.txt", isUntracked: true });
    expect(status.droppedRecords).toBe(0); // unmerged "u" records parse clean
  });

  test("empty repository yields a sane model", async () => {
    const status = await loadStatus(root);
    expect(status.entries).toEqual([]);
    expect(status.branch.head).toBe("main");
    expect(status.branch.ahead).toBe(0);
  });
});
