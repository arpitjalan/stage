/**
 * End-to-end `/` filtering: the list NARROWS to matches (hunk-style, not
 * lazygit's jump-search), the whole keymap operates on the narrowed set, and
 * the filter input isolates the keyboard while focused.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { createFixtureRepo, launchApp, seedBasicRepo, type AppHarness } from "./harness";

let harness: AppHarness | null = null;

// This suite pins the filter MECHANICS (input isolation, esc/backspace,
// narrowing) whose assertions assume plain substring semantics — the
// fff-served fuzzy paths (files/explorer) have their own flow tests.
beforeEach(() => {
  process.env["STAGE_NO_FFF"] = "1";
});

afterEach(async () => {
  delete process.env["STAGE_NO_FFF"];
  await harness?.dispose();
  harness = null;
});

async function launchDirtyRepo() {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write(
    "src/app.ts",
    fs.readFileSync(path.join(repo.root, "src/app.ts"), "utf8") + "const extra = 2;\n",
  );
  repo.write("notes.txt", "an untracked note\n");
  harness = await launchApp(repo, { width: 170 });
  // ".? notes.txt" is the files-panel ROW (status prefix) — the main pane may
  // also mention notes.txt, so panel assertions use the prefixed form.
  await harness.waitForText(".? notes.txt");
  return harness;
}

test("typing narrows live, isolates the keyboard, and esc restores", async () => {
  const app = await launchDirtyRepo();
  await app.press("/");
  await app.waitForText("enter apply"); // the filter context footer
  await app.type("app");
  await app.waitForGone(".? notes.txt"); // narrowed away
  await app.waitForText("1/1");
  // Keyboard isolation: "3" is text for the input, not a panel jump.
  await app.press("3");
  await app.waitForText("no matches"); // "app3" matches nothing — and it narrowed live
  expect(app.screen()).toContain("/app3");
  // esc clears the query and closes the input; the full list returns.
  await app.press("ESCAPE");
  await app.waitForText(".? notes.txt");
  await app.waitForGone("no matches");
});

test("backspace on an empty query dismisses the filter; with text it just deletes", async () => {
  const app = await launchDirtyRepo();
  await app.press("/");
  await app.waitForText("enter apply");
  await app.type("z");
  await app.waitForText("no matches");
  // First backspace deletes the "z" — still editing.
  await app.press("BACKSPACE");
  await app.waitForGone("no matches");
  expect(app.screen()).toContain("enter apply");
  // Second backspace hits the empty query — the input dismisses.
  await app.press("BACKSPACE");
  await app.waitForGone("enter apply");
  await app.waitForText("space stage/unstage");
});

test("enter keeps the filter; actions target the narrowed list; esc clears after", async () => {
  const app = await launchDirtyRepo();
  await app.press("/");
  await app.waitForText("enter apply");
  await app.type("app");
  await app.waitForGone(".? notes.txt");
  await app.press("RETURN"); // apply: keep the filter, return to the list
  await app.waitForText("space stage/unstage"); // files footer is back
  expect(app.screen()).toContain("/app"); // committed-filter indicator row

  await app.press(" "); // stages the (only) visible file
  await app.waitForText("staged src/app.ts");
  expect(app.repo.git("diff --cached --numstat")).toContain("src/app.ts");
  expect(app.repo.git("diff --cached --numstat")).not.toContain("notes.txt");

  // esc on the narrowed list clears the committed filter.
  await app.press("ESCAPE");
  await app.waitForText(".? notes.txt");
});

test("d (discard) under a filter can only destroy the visible file", async () => {
  const app = await launchDirtyRepo();
  await app.press("/");
  await app.waitForText("enter apply");
  await app.type("app");
  await app.waitForGone(".? notes.txt");
  await app.press("RETURN");
  await app.waitForText("space stage/unstage");

  // The destructive key targets the narrowed selection — this is the
  // data-loss-shaped invariant, so it gets its own test.
  await app.press("d");
  // Unstaged-only, so no menu: straight to the confirm, which now names what
  // it takes.
  await app.waitForText("Discard all changes in this file?");
  await app.press("y");
  await app.waitForText("discarded src/app.ts");
  expect(app.repo.git("status --porcelain")).not.toContain("src/app.ts");
  // The filtered-out untracked file survives untouched.
  expect(app.repo.git("status --porcelain")).toContain("?? notes.txt");
  expect(fs.existsSync(path.join(app.repo.root, "notes.txt"))).toBe(true);
});

test("a (toggle all) stages only the narrowed files, never hidden ones", async () => {
  const app = await launchDirtyRepo();
  await app.press("/");
  await app.waitForText("enter apply");
  await app.type("app");
  await app.waitForGone(".? notes.txt");
  await app.press("RETURN");
  await app.waitForText("space stage/unstage");

  await app.press("a");
  await app.waitForText("staged 1 matching file");
  expect(app.repo.git("diff --cached --numstat")).toContain("src/app.ts");
  // The filtered-out untracked file must be untouched.
  expect(app.repo.git("status --porcelain")).toContain("?? notes.txt");
});
