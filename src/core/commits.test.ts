import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadCommitDetails, loadCommits } from "./commits";

let root: string;
const git = (args: string) => execSync(`git ${args}`, { cwd: root, encoding: "utf8" });

function commitWithMessage(message: string) {
  fs.appendFileSync(path.join(root, "f.txt"), "x\n");
  git("add -A");
  // -F keeps control bytes intact (git only forbids NUL).
  const messagePath = path.join(root, ".msg");
  fs.writeFileSync(messagePath, message);
  git(`commit -q -F ${JSON.stringify(messagePath)}`);
  fs.rmSync(messagePath);
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "stage-commits-test-"));
  git("init -q -b main");
  git("config user.email t@t");
  git("config user.name t");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("log parsing is immune to control bytes in messages", () => {
  test("a subject containing 0x1e/0x1f cannot fracture the commit list", async () => {
    commitWithMessage("plain first commit");
    commitWithMessage("evil \x1e subject \x1f with separators");

    const commits = await loadCommits(root);
    expect(commits).toHaveLength(2);
    expect(commits[0]!.subject).toContain("evil");
    expect(commits[0]!.subject).toContain("with separators");
    // Every hash must be a real 40-char object id (no phantom rows).
    for (const commit of commits) {
      expect(commit.hash).toMatch(/^[0-9a-f]{40}$/);
    }
  });

  test("a body containing 0x1f is not truncated", async () => {
    commitWithMessage("subject line\n\nbody before \x1f body after");
    const details = await loadCommitDetails(root, "HEAD");
    expect(details.body).toContain("body before");
    expect(details.body).toContain("body after");
  });
});

describe("graph fields (parents + author)", () => {
  test("parents come back in %P order and the merge row carries both", async () => {
    commitWithMessage("base");
    const baseHash = git("rev-parse HEAD").trim();
    git("checkout -q -b side");
    commitWithMessage("side work");
    const sideHash = git("rev-parse HEAD").trim();
    git("checkout -q main");
    commitWithMessage("main work");
    const mainHash = git("rev-parse HEAD").trim();
    git("merge -q --no-ff -m merged side");

    const commits = await loadCommits(root);
    const merge = commits.find((commit) => commit.subject === "merged")!;
    // First parent = the branch merged INTO (main), second = the merged one.
    expect(merge.parents).toEqual([mainHash, sideHash]);
    const base = commits.find((commit) => commit.hash === baseHash)!;
    expect(base.parents).toEqual([]);
    for (const commit of commits) {
      expect(commit.author).toBe("t");
    }
  });

  test("an octopus merge carries all parents in %P order", async () => {
    const commitFile = (file: string, message: string) => {
      fs.appendFileSync(path.join(root, file), "x\n");
      git("add -A");
      git(`commit -q -m ${JSON.stringify(message)}`);
    };
    commitWithMessage("base");
    for (const branch of ["b1", "b2"]) {
      git(`checkout -q -b ${branch} main`);
      commitFile(`${branch}.txt`, `${branch} work`);
    }
    git("checkout -q main");
    // main needs its own commit or the octopus fast-forwards past it and
    // records only two parents.
    commitFile("main.txt", "main work");
    git("merge -q -m octopus b1 b2");

    const merge = (await loadCommits(root)).find((commit) => commit.subject === "octopus")!;
    expect(merge.parents).toHaveLength(3);
    expect(merge.parents.every((parent) => /^[0-9a-f]{40}$/.test(parent))).toBe(true);
  });

  test("topo-order groups a branch's commits even when dates interleave", async () => {
    // Same-second commits are the recorded branch-tie hazard; topo-order must
    // keep each side contiguous regardless of timestamps.
    const commitFile = (file: string, message: string) => {
      fs.appendFileSync(path.join(root, file), "x\n");
      git("add -A");
      git(`commit -q -m ${JSON.stringify(message)}`);
    };
    commitWithMessage("base");
    git("checkout -q -b side");
    commitFile("side.txt", "side 1");
    commitFile("side.txt", "side 2");
    git("checkout -q main");
    commitFile("main.txt", "main 1");
    git("merge -q --no-ff -m merged side");

    const subjects = (await loadCommits(root)).map((commit) => commit.subject);
    const side1 = subjects.indexOf("side 1");
    const side2 = subjects.indexOf("side 2");
    expect(Math.abs(side2 - side1)).toBe(1);
  });
});

describe("log cache", () => {
  test("new commits invalidate the cached list", async () => {
    commitWithMessage("first");
    const before = await loadCommits(root);
    expect(before).toHaveLength(1);

    commitWithMessage("second");
    const after = await loadCommits(root);
    expect(after).toHaveLength(2);
    expect(after[0]!.subject).toBe("second");
  });
});
