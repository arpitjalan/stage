/**
 * Files-panel status filter (lazygit's <c-b>): the radio menu narrows the
 * panel, the narrowing is announced in its own row, and — the part that
 * matters — every files verb acts on the NARROWED list, so "toggle all"
 * can never reach a file the filter is hiding.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { claimTempConfigHome, createFixtureRepo, launchApp, seedBasicRepo } from "./harness";
import type { AppHarness } from "./harness";

let harness: AppHarness | null = null;
let restoreConfigHome: () => void;

beforeEach(() => {
  restoreConfigHome = claimTempConfigHome("stage-statusfilter-");
});

afterEach(async () => {
  await harness?.dispose();
  harness = null;
  restoreConfigHome();
});

/** staged.ts staged · dirty.ts modified-unstaged · fresh.ts untracked. */
function seedThreeStates(repo: ReturnType<typeof createFixtureRepo>) {
  seedBasicRepo(repo);
  repo.write("staged.ts", "export const staged = 1;\n");
  repo.git("add staged.ts");
  repo.write("src/app.ts", "const alpha = 2;\n");
  repo.write("fresh.ts", "export const fresh = 1;\n");
  return repo;
}

test("ctrl+b narrows the panel to one status class and says so", async () => {
  const repo = seedThreeStates(createFixtureRepo());
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("staged.ts");
  await harness.waitForText("fresh.ts");

  await harness.press("b", { ctrl: true });
  await harness.waitForText("Filter files by status");
  // Menu order is FILE_STATUS_FILTERS; the cursor opens on the active one
  // ("all"), so one j reaches staged.
  await harness.press("j");
  await harness.press("RETURN");

  // The focused panel's own n/m is the settle signal: unlike a filename it
  // cannot be echoed by a main pane still painting the previous selection.
  const filtered = await harness.waitForText("1/1");
  expect(filtered).toContain("status: staged");
  expect(filtered).toContain("staged.ts");
  expect(filtered).not.toContain("fresh.ts");

  // Back to all: the note row goes with it.
  await harness.press("b", { ctrl: true });
  await harness.press("k");
  await harness.press("RETURN");
  // 2/3, not 1/3: widening restores the cursor onto the file it was on
  // (staged.ts), which is row 2 once the hidden rows come back.
  const all = await harness.waitForText("2/3");
  expect(all).toContain("fresh.ts");
  expect(all).not.toContain("status: staged");
});

test("- and = do nothing while a / query flattens the rows", async () => {
  const repo = seedThreeStates(createFixtureRepo());
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("fresh.ts");
  await harness.press("`");
  await harness.waitForText("▾  src/");

  await harness.press("/");
  await harness.type("ts");
  await harness.press("RETURN");
  await harness.waitForText("src/app.ts"); // flat rows: full paths
  await harness.press("-"); // no folds to move here

  // Clearing the filter must return the tree the user left, NOT a fully
  // folded one: the fold state is what the guard protects.
  await harness.press("ESCAPE");
  const restored = await harness.waitForText("▾  src/");
  expect(restored).toContain("app.ts");
});

test("toggle-all under a status filter never touches a hidden file", async () => {
  const repo = seedThreeStates(createFixtureRepo());
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("fresh.ts");

  // Narrow to untracked: fresh.ts only.
  await harness.press("b", { ctrl: true });
  await harness.waitForText("Filter files by status");
  for (let i = 0; i < 4; i += 1) {
    await harness.press("j"); // all → staged → unstaged → tracked → untracked
  }
  await harness.press("RETURN");
  const narrowed = await harness.waitForText("1/1");
  expect(narrowed).toContain("status: untracked");
  expect(narrowed).toContain("fresh.ts");

  await harness.press("a");
  await harness.waitForText("staged 1 matching file");

  // The landmine: the whole-repo stageAll would have swept src/app.ts in too.
  const porcelain = repo.git("status --porcelain");
  expect(porcelain).toContain("A  fresh.ts");
  expect(porcelain).toContain(" M src/app.ts");
});

test("the filter narrows the corpus in tree mode and under a / query too", async () => {
  const repo = seedThreeStates(createFixtureRepo());
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("fresh.ts");

  // Tree mode renders through buildFileTreeRows, a different branch of the
  // memo than the flat rows the other tests exercise.
  await harness.press("`");
  await harness.waitForText("▾  src/");
  await harness.press("b", { ctrl: true });
  await harness.waitForText("Filter files by status");
  await harness.press("j");
  await harness.press("RETURN");
  const tree = await harness.waitForText("status: staged");
  expect(tree).toContain("staged.ts");
  expect(tree).not.toContain("▾  src/"); // src/app.ts is unstaged — dir gone

  // …and the third branch: `/` flattens the rows, and the narrowing must
  // survive that too, or `a` would act on files the panel is hiding.
  await harness.press("/");
  await harness.type("ts");
  await harness.press("RETURN");
  const filtered = await harness.waitForText("1/1");
  expect(filtered).toContain("staged.ts");
  expect(filtered).not.toContain("fresh.ts");
});

test("an empty result says no matches, not working tree clean", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("src/app.ts", "const alpha = 2;\n"); // unstaged only, nothing staged
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("src/app.ts");

  await harness.press("b", { ctrl: true });
  await harness.press("j");
  await harness.press("RETURN");
  // "no matches" IS the assertion: the panel renders one message, and the
  // registry's "working tree clean" would be a lie about the repo here.
  const empty = await harness.waitForText("no matches");
  expect(empty).toContain("status: staged");
});
