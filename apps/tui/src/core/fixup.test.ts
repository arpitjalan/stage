import { afterEach, beforeEach, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findFixupBase, parseZeroContextDiff, peelFixupSubject } from "./fixup";
import { loadCommits } from "./commits";

let root: string;
const git = (args: string) =>
  execSync(`git ${args}`, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

function write(name: string, lines: string[]) {
  fs.writeFileSync(path.join(root, name), lines.join("\n") + "\n");
}

function commit(message: string) {
  git("add -A");
  git(`commit -qm "${message}"`);
  return git("rev-parse HEAD").trim();
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "stage-fixup-test-"));
  git("init -q -b main");
  git("config user.email t@t");
  git("config user.name t");
  git("config commit.gpgsign false");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const find = async () => findFixupBase(root, await loadCommits(root));

test("a staged edit to one commit's lines finds that commit", async () => {
  write("a.txt", ["one", "two", "three"]);
  commit("base");
  write("a.txt", ["one", "two CHANGED", "three"]);
  const editTarget = commit("edit line two");
  write("b.txt", ["unrelated"]);
  commit("unrelated");

  // Re-edit the line commit "edit line two" owns, and stage it.
  write("a.txt", ["one", "two CHANGED AGAIN", "three"]);
  git("add a.txt");

  const result = await find();
  expect(result).toEqual({ sha: editTarget, addedHunksIgnored: false });
});

test("edits owned by TWO commits report the ambiguity, newest first", async () => {
  write("a.txt", ["one", "two"]);
  commit("base");
  write("a.txt", ["one CHANGED", "two"]);
  commit("first edit");
  write("a.txt", ["one CHANGED", "two CHANGED"]);
  commit("second edit");

  write("a.txt", ["one X", "two X"]);
  git("add a.txt");

  const result = await find();
  expect("error" in result && result.error).toContain("span 2 commits");
  expect("error" in result && result.error).toContain("second edit");
});

test("a pure insertion between one commit's lines anchors to it via both neighbors", async () => {
  write("a.txt", ["one", "two", "three"]);
  const base = commit("base");

  write("a.txt", ["one", "INSERTED", "two", "three"]);
  git("add a.txt");

  const result = await find();
  expect(result).toEqual({ sha: base, addedHunksIgnored: false });
});

test("an end-of-file append anchors to the before-neighbor alone", async () => {
  write("a.txt", ["one"]);
  const base = commit("base");

  write("a.txt", ["one", "APPENDED"]);
  git("add a.txt");

  const result = await find();
  expect(result).toEqual({ sha: base, addedHunksIgnored: false });
});

test("disagreeing neighbors pick the NEWER commit", async () => {
  write("a.txt", ["old line", "placeholder"]);
  commit("base");
  write("a.txt", ["old line", "new line"]);
  const newer = commit("rewrite second line");

  // Insert BETWEEN a base-owned line and a newer-owned line.
  write("a.txt", ["old line", "INSERTED", "new line"]);
  git("add a.txt");

  const result = await find();
  expect(result).toEqual({ sha: newer, addedHunksIgnored: false });
});

test("mixed hunks: deleted lines decide, added-only hunks flag the warning", async () => {
  write("a.txt", ["one", "two", "three"]);
  commit("base");
  write("a.txt", ["one", "two EDITED", "three"]);
  const editTarget = commit("edit two");

  // One hunk deletes an editTarget line; a second (far away, forced by -U0)
  // only adds.
  write("a.txt", ["one", "two REEDITED", "three", "APPENDED"]);
  git("add a.txt");

  const result = await find();
  expect(result).toEqual({ sha: editTarget, addedHunksIgnored: true });
});

test("a staged NEW file refuses with a real message", async () => {
  write("a.txt", ["one"]);
  commit("base");
  write("fresh.txt", ["brand new"]);
  git("add fresh.txt");

  const result = await find();
  expect("error" in result && result.error).toContain("NEW file");
});

test("edits to ROOT-commit lines find the root (boundary ^ hashes stripped)", async () => {
  write("a.txt", ["one", "two"]);
  const rootSha = commit("the root");
  write("b.txt", ["later"]);
  commit("later");

  // Deleting a root-owned line: blame marks the root with a ^ prefix.
  write("a.txt", ["one"]);
  git("add a.txt");

  const result = await find();
  expect(result).toEqual({ sha: rootSha, addedHunksIgnored: false });
});

test("fixup! chain candidates collapse onto their base instead of reading as ambiguity", async () => {
  write("a.txt", ["one", "two"]);
  commit("base");
  write("a.txt", ["one EDITED", "two"]);
  const target = commit("edit one");
  write("a.txt", ["one EDITED", "two EDITED"]);
  git("add -A");
  git('commit -qm "fixup! edit one"');

  // Staged edit touches lines from BOTH "edit one" and its fixup!.
  write("a.txt", ["one X", "two X"]);
  git("add a.txt");

  const result = await find();
  expect(result).toEqual({ sha: target, addedHunksIgnored: false });
});

test("a staged RENAME+edit blames the OLD path at HEAD and finds the base", async () => {
  // A file BIG enough that git's rename detection pairs it (a tiny file
  // diffs as delete+add — empirically verified — and then "span N commits"
  // is the honest answer, not a rename at all).
  const lines = Array.from({ length: 12 }, (_, i) => `line number ${i}`);
  write("old-name.txt", lines);
  commit("base");
  const edited = [...lines];
  edited[5] = "line number 5 EDITED";
  write("old-name.txt", edited);
  const editTarget = commit("edit line five");

  // Rename + re-edit the owned line, staged together: the rename diff's ---
  // side carries old-name.txt, which is what HEAD can blame.
  git("mv old-name.txt new-name.txt");
  const final = [...edited];
  final[5] = "line number 5 FINAL";
  write("new-name.txt", final);
  git("add -A");

  const result = await find();
  expect(result).toEqual({ sha: editTarget, addedHunksIgnored: false });
});

test("nothing staged refuses without spawning blame", async () => {
  write("a.txt", ["one"]);
  commit("base");
  write("a.txt", ["one UNSTAGED"]);

  const result = await find();
  expect("error" in result && result.error).toContain("nothing staged");
});

test("parseZeroContextDiff: filenames with spaces keep them (trailing-tab strip)", () => {
  const diff = [
    "diff --git a/has space.txt b/has space.txt",
    "index 000..111 100644",
    "--- a/has space.txt\t",
    "+++ b/has space.txt\t",
    "@@ -2,1 +2,1 @@",
    "-old",
    "+new",
  ].join("\n");
  const { deleted } = parseZeroContextDiff(diff);
  expect(deleted).toEqual([{ filename: "has space.txt", startLine: 2, deletedLines: 1 }]);
});

test("peelFixupSubject handles repeated prefixes", () => {
  expect(peelFixupSubject("fixup! amend! fixup! do a thing")).toEqual({
    base: "do a thing",
    isFixup: true,
  });
  expect(peelFixupSubject("plain subject")).toEqual({ base: "plain subject", isFixup: false });
});
