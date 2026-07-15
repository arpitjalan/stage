/**
 * runCustomShellCommand: captures output, and — critically — never HANGS.
 * A backgrounded child holding the pipe, or a git subcommand that would open
 * an interactive editor, must resolve promptly instead of wedging.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runGit } from "./gitRunner";
import { runCustomShellCommand } from "./mutations";

let root: string;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "stage-cc-run-"));
  await runGit(["init", "-q", "-b", "main"], { cwd: root });
  await runGit(["config", "user.email", "t@e.com"], { cwd: root });
  await runGit(["config", "user.name", "T"], { cwd: root });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

test("captures stdout and a zero exit", async () => {
  const res = await runCustomShellCommand(root, "echo hello");
  expect(res.exitCode).toBe(0);
  expect(res.stdout.trim()).toBe("hello");
});

test("captures stderr and a non-zero exit", async () => {
  const res = await runCustomShellCommand(root, "echo oops 1>&2; exit 3");
  expect(res.exitCode).toBe(3);
  expect(res.stderr.trim()).toBe("oops");
});

test("runs in the repo root (cwd)", async () => {
  fs.writeFileSync(path.join(root, "marker.txt"), "x");
  const res = await runCustomShellCommand(root, "ls");
  expect(res.stdout).toContain("marker.txt");
});

test("a backgrounded child holding the pipe does NOT hang the result", async () => {
  const start = Date.now();
  const res = await runCustomShellCommand(root, "sleep 5 & echo done");
  // Returns on the foreground exit (~instant + a small grace), NOT after the
  // backgrounded sleep's 5s — the old pipe-EOF wait would wedge here.
  expect(Date.now() - start).toBeLessThan(2000);
  expect(res.exitCode).toBe(0);
});

test("a git subcommand that would open an editor fails fast, not hangs", async () => {
  fs.writeFileSync(path.join(root, "a.txt"), "a\n");
  await runGit(["add", "-A"], { cwd: root });
  // `git commit` with no -m would launch $EDITOR on a /dev/null stdin and block
  // forever; the pinned GIT_EDITOR makes it resolve (empty message → abort).
  const start = Date.now();
  const res = await runCustomShellCommand(root, "git commit");
  expect(Date.now() - start).toBeLessThan(3000);
  expect(res.exitCode).not.toBe(0);
});
