/**
 * Golden tests for the read-runner's two spawn optimizations against real git:
 * in-flight dedup (identical concurrent reads share one process) and abort
 * cancellation (a superseded read kills its child and rejects quietly).
 */

import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GitAbortError, gitSpawnCount, isGitAbortError, runGitText } from "./gitRunner";

let root: string;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "stage-runner-test-"));
  const git = (args: string) => Bun.spawnSync(["git", ...args.split(" ")], { cwd: root }).exitCode;
  git("init -q -b main");
  git("config user.email test@example.com");
  git("config user.name Test");
  git("config commit.gpgsign false");
  fs.writeFileSync(path.join(root, "a.txt"), "one\ntwo\nthree\n");
  Bun.spawnSync(["git", "add", "-A"], { cwd: root });
  Bun.spawnSync(["git", "commit", "-qm", "init"], { cwd: root });
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

test("dedupe: two concurrent identical reads share ONE process", async () => {
  const before = gitSpawnCount();
  const [a, b] = await Promise.all([
    runGitText(["rev-parse", "HEAD"], { cwd: root, dedupe: true }),
    runGitText(["rev-parse", "HEAD"], { cwd: root, dedupe: true }),
  ]);
  expect(gitSpawnCount() - before).toBe(1);
  expect(a).toBe(b);
  expect(a.trim().length).toBe(40);
});

test("dedupe off: two identical reads spawn TWO processes", async () => {
  const before = gitSpawnCount();
  await Promise.all([
    runGitText(["rev-parse", "HEAD"], { cwd: root }),
    runGitText(["rev-parse", "HEAD"], { cwd: root }),
  ]);
  expect(gitSpawnCount() - before).toBe(2);
});

test("dedupe only collapses CONCURRENT calls, not sequential ones", async () => {
  const before = gitSpawnCount();
  await runGitText(["rev-parse", "HEAD"], { cwd: root, dedupe: true });
  await runGitText(["rev-parse", "HEAD"], { cwd: root, dedupe: true });
  // The first settled and dropped its map entry before the second began.
  expect(gitSpawnCount() - before).toBe(2);
});

test("dedupe never merges different argv", async () => {
  const before = gitSpawnCount();
  await Promise.all([
    runGitText(["rev-parse", "HEAD"], { cwd: root, dedupe: true }),
    runGitText(["rev-parse", "--short", "HEAD"], { cwd: root, dedupe: true }),
  ]);
  expect(gitSpawnCount() - before).toBe(2);
});

test("signal: an already-aborted read rejects with GitAbortError, no spawn", async () => {
  const controller = new AbortController();
  controller.abort();
  const before = gitSpawnCount();
  let caught: unknown;
  try {
    await runGitText(["rev-parse", "HEAD"], { cwd: root, signal: controller.signal });
  } catch (error) {
    caught = error;
  }
  expect(isGitAbortError(caught)).toBe(true);
  expect(gitSpawnCount() - before).toBe(0);
});

test("signal: aborting an in-flight read kills it and rejects with GitAbortError", async () => {
  const controller = new AbortController();
  const pending = runGitText(["rev-parse", "HEAD"], { cwd: root, signal: controller.signal });
  controller.abort();
  let caught: unknown;
  try {
    await pending;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(GitAbortError);
});

test("a non-aborted joiner still gets the result when another aborts", async () => {
  // Two dedup joiners share one process; one aborts, the other must still
  // resolve — the shared child is killed only when the LAST joiner aborts.
  const controller = new AbortController();
  const aborter = runGitText(["rev-parse", "HEAD"], {
    cwd: root,
    dedupe: true,
    signal: controller.signal,
  });
  const survivor = runGitText(["rev-parse", "HEAD"], { cwd: root, dedupe: true });
  controller.abort();
  let caught: unknown;
  try {
    await aborter;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(GitAbortError);
  const value = await survivor;
  expect(value.trim().length).toBe(40);
});
