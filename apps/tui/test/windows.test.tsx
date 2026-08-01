/**
 * The three WINDOWS (git panels · explorer · search) and the strip that names
 * them. Each replaces the sidebar wholesale, so the questions here are: does a
 * window key take you there and back, can panel CYCLING leak out of a window,
 * and does the strip advertise the live keys and switch on a click.
 */

import { afterEach, expect, test } from "bun:test";
import { setKeyOverrides } from "../src/ui/keys";
import { createFixtureRepo, launchApp, seedBasicRepo, type AppHarness } from "./harness";

let harness: AppHarness | null = null;

afterEach(async () => {
  await harness?.dispose();
  harness = null;
  // Overrides mutate the shared module table; never leak into other files.
  expect(setKeyOverrides({})).toEqual([]);
});

function seedRepo() {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("src/app.ts", "const alpha = 2;\n");
  return repo;
}

test("the strip names both windows, with the live key for each", async () => {
  harness = await launchApp(seedRepo(), { width: 170 });
  const git = await harness.waitForText("[2] Files");
  // Keys come from the table, so the strip teaches the way out of the git
  // window — where nothing else on screen mentions it.
  expect(git).toContain("Git 1-5");
  expect(git).toContain("Explorer E");

  await harness.press("E");
  const explorer = await harness.waitForText("git panels");
  expect(explorer).toContain("Explorer E"); // still named while it is active
  // Which entry is LIT is colour, which a character frame cannot see; that
  // half was verified against a screenshot of the real binary.
});

test("E toggles: into the explorer, then back to the panel it left", async () => {
  harness = await launchApp(seedRepo(), { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press("4"); // commits — NOT the default panel
  await harness.waitForText("[4] Commits");
  await harness.press("E");
  await harness.waitForText("▸  src/");

  // Back to Commits, not to Files: the toggle resumes where it left.
  await harness.press("E");
  const back = await harness.waitForText("[4] Commits");
  expect(back).not.toContain("▸  src/");
  expect(back).toContain("initial commit"); // the commits list, under focus
});

test("E from the search window opens the explorer (a toggle, not a swap-back)", async () => {
  harness = await launchApp(seedRepo(), { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press("g", { ctrl: true });
  await harness.waitForText("esc clear"); // the query input, not the strip's own "Search"
  // The empty-query grep opens its INPUT, which owns every printable key —
  // commit the (empty) query first, or E types itself into it.
  await harness.press("RETURN");
  await harness.press("E");
  const explorer = await harness.waitForText("▸  src/");
  expect(explorer).not.toContain("press / and type to grep");
});

test("ctrl+g toggles too — back to the git panel the search window was opened from", async () => {
  harness = await launchApp(seedRepo(), { width: 170 });
  await harness.waitForText("[2] Files");
  await harness.press("3"); // branches — the panel the toggle must resume
  await harness.waitForText("[3] Branches");

  await harness.press("g", { ctrl: true });
  await harness.waitForText("esc clear"); // an empty query opens the input…
  await harness.press("ESCAPE"); // …which owns the keyboard until it closes
  await harness.waitForGone("esc clear");

  await harness.press("g", { ctrl: true });
  const back = await harness.waitForText("[3] Branches");
  expect(back).not.toContain("press / and type to grep");
});

test("]/[ swaps the explorer window's two halves; each key lands on its own", async () => {
  harness = await launchApp(seedRepo(), { width: 170 });
  await harness.waitForText("[2] Files");

  // E lands on the tree, and the tab strip names the other half.
  await harness.press("E");
  const tree = await harness.waitForText("▸  src/");
  expect(tree).toContain("Explorer Search");

  // ] swaps to grep WITHOUT a trip back through the git panels.
  await harness.press("]");
  const grep = await harness.waitForText("press / and type to grep");
  expect(grep).not.toContain("▸  src/");
  await harness.press("[");
  await harness.waitForText("▸  src/");

  // ctrl+g opens the same window straight onto the Search half…
  await harness.press("g", { ctrl: true });
  await harness.waitForText("esc clear");
  await harness.press("ESCAPE");
  await harness.waitForGone("esc clear"); // the input owns keys until it closes
  // …and E from there SWITCHES tabs rather than leaving the window.
  await harness.press("E");
  const back = await harness.waitForText("▸  src/");
  expect(back).not.toContain("[2] Files");
});

test("clicking a tab title switches to it, in every tabbed slot", async () => {
  harness = await launchApp(seedRepo(), { width: 170 });
  await harness.waitForText("[2] Files");

  // The git slots. Asserted on each tab's CONTENT: the strip lists all three
  // titles whichever is up, so the titles prove nothing about what switched.
  await harness.clickText("Worktrees");
  await harness.waitForText("current main"); // the main worktree's row
  await harness.clickText("Submodules");
  await harness.waitForText("no submodules");
  await harness.clickText("Remotes");
  await harness.waitForText("no remotes — n adds one");
  await harness.clickText("Tags");
  await harness.waitForText("no tags");
  await harness.clickText("Reflog");
  await harness.waitForText("commit (initial)"); // a reflog row, not a commit

  // …and the explorer window's own strip, one row under the window strip.
  await harness.press("E");
  await harness.waitForText("▸  src/");
  await harness.clickText("Search");
  const grep = await harness.waitForText("press / and type to grep");
  expect(grep).not.toContain("▸  src/");
});

test("tab and h/l cannot leave the window they are in", async () => {
  harness = await launchApp(seedRepo(), { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press("E");
  await harness.waitForText("▸  src/");
  // Cycling is a no-op here: one panel fills the sidebar, and landing on a git
  // panel would swap the whole sidebar out from under a plain movement key.
  await harness.press("TAB");
  await harness.press("l");
  await harness.press("h");
  const explorer = await harness.waitForText("▸  src/");
  expect(explorer).not.toContain("[2] Files");
  expect(explorer).not.toContain("[1] Status");

  // In the git window it still cycles, and still cannot reach the explorer:
  // five panels, five stops, back where it started. Asserted on the FOOTER —
  // all five panel titles render at once, so a title proves nothing about
  // where focus actually landed.
  await harness.press("1");
  await harness.waitForText("[1] Status");
  for (let step = 0; step < 5; step += 1) {
    await harness.press("TAB");
  }
  // The status panel's own footer row — five stops lands back on it.
  const git = await harness.waitForText("enter recent repos");
  expect(git).not.toContain("▸  src/");
});

test("6 is unbound — the digits address the git window only", async () => {
  harness = await launchApp(seedRepo(), { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press("6");
  const after = await harness.waitForText("[2] Files");
  expect(after).not.toContain("▸  src/"); // no explorer, and nothing else moved
  expect(after).toContain("[5] Stash");
});

test("clicking the strip switches windows; clicking the active one does nothing", async () => {
  harness = await launchApp(seedRepo(), { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.clickText("Explorer");
  await harness.waitForText("▸  src/");

  // The Git entry resumes the panel that was focused when the window was left.
  await harness.clickText("Git");
  const git = await harness.waitForText("[2] Files");
  expect(git).not.toContain("▸  src/");

  await harness.clickText("Git"); // already there: no move, no crash
  expect(await harness.waitForText("[2] Files")).not.toContain("▸  src/");
});

test("the explorer key survives the minimum sidebar width", async () => {
  // The explorer's key appears NOWHERE else on screen, so it is the last hint
  // dropped: Git's digits repeat the panel badges and go first.
  harness = await launchApp(seedRepo(), { width: 100 });
  const narrow = await harness.waitForText("[2] Files");
  expect(narrow).toContain("Explorer E");
});

test("a rebound explorer key moves what the strip advertises, and what dispatches", async () => {
  expect(setKeyOverrides({ "global.explorer": "<c-e>" })).toEqual([]);
  harness = await launchApp(seedRepo(), { width: 170 });
  const git = await harness.waitForText("[2] Files");
  expect(git).toContain("Explorer ctrl+e"); // read from the live table, not written
  expect(git).not.toContain("Explorer E");

  await harness.press("E"); // the default is gone, not merely shadowed
  expect(await harness.waitForText("[2] Files")).not.toContain("git panels");
  await harness.press("e", { ctrl: true });
  await harness.waitForText("git panels");
});

test("E toggles out of the explorer from the MAIN pane too", async () => {
  harness = await launchApp(seedRepo(), { width: 170 });
  await harness.waitForText("[2] Files");
  await harness.press("3"); // branches — the panel the toggle must resume
  await harness.waitForText("[3] Branches");

  await harness.press("E");
  await harness.waitForText("git panels");
  await harness.press("0"); // into the main pane: the window follows its CONTENT
  await harness.waitForGone("git panels");

  await harness.press("E");
  const back = await harness.waitForText("[3] Branches");
  expect(back).not.toContain("▸  src/");
});
