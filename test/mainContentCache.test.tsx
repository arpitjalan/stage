/**
 * The main-content LRU cache must never serve a STALE diff. A StatusEntry's
 * path/index/worktree codes don't change when an already-modified file is
 * edited again, so the cache key folds in the refresh generation — any refresh
 * invalidates. This test edits a modified file a second time (codes unchanged),
 * refreshes, and asserts the main pane shows the NEW diff, not the cached old
 * one — the guard against the stale-key bug.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  claimTempConfigHome,
  createFixtureRepo,
  launchApp,
  seedBasicRepo,
  type AppHarness,
} from "./harness";

let harness: AppHarness | null = null;
let restoreConfigHome: () => void;

beforeEach(() => {
  restoreConfigHome = claimTempConfigHome("stage-maincache-");
});

afterEach(async () => {
  await harness?.dispose();
  harness = null;
  restoreConfigHome();
});

function edit(alphaValue: string) {
  return (
    [`const alpha = ${alphaValue};`, "const bravo = 1;", "const charlie = 1;", "const delta = 1;"]
      .concat(["const echo = 1;", "const foxtrot = 1;", "const golf = 1;", "const hotel = 1;"])
      .join("\n") + "\n"
  );
}

test("re-editing a modified file + refresh shows the NEW diff (no stale cache)", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("src/app.ts", edit("111")); // modified: status is ".M"
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText(".M src/app.ts");

  // The compact diff of the first edit is built (and cached under its key).
  await harness.waitForText("const alpha = 111;");

  // Edit AGAIN — the status codes stay ".M", so a freshness-free cache key
  // would collide with the first build.
  repo.write("src/app.ts", edit("222"));
  await harness.press("r", { shift: true }); // global.refresh bumps refreshToken

  // The new content must appear; the old addition must be gone.
  const fresh = await harness.waitForText("const alpha = 222;");
  expect(fresh).not.toContain("const alpha = 111;");
});
