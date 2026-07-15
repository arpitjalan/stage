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
