/**
 * Diffing mode (lazygit's W / <c-e>): the menu marks a ref, then every
 * diffable panel selection renders `git diff <ref> <selected>` in the main
 * pane. W again offers swap/exit; esc releases the mark from any panel.
 */

import { afterEach, expect, test } from "bun:test";
import { createFixtureRepo, launchApp, type AppHarness } from "./harness";

let harness: AppHarness | null = null;

afterEach(async () => {
  await harness?.dispose();
  harness = null;
});

/** main and side diverge: each edits a.txt its own way; side adds side.txt. */
function seedTwoBranches() {
  const repo = createFixtureRepo();
  repo.write("a.txt", "base\n");
  repo.git("add -A");
  repo.git('commit -qm "base"');
  repo.git("checkout -q -b side");
  repo.write("a.txt", "side\n");
  repo.write("side.txt", "extra\n");
  repo.git("add -A");
  repo.git('commit -qm "side work"');
  repo.git("checkout -q main");
  repo.write("a.txt", "main\n");
  repo.git("add -A");
  repo.git('commit -qm "main work"');
  return repo;
}

test("W marks a branch; selecting another renders the two-ref diff; esc exits", async () => {
  const repo = seedTwoBranches();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("main work");

  await harness.press("3"); // branches (cursor on main, the head)
  await harness.type("W");
  await harness.waitForText("Diffing"); // the menu
  await harness.waitForText("diff main");
  await harness.press("RETURN"); // mark main
  await harness.waitForText("diffing main — select any ref");

  await harness.press("j"); // main → side
  // The two-ref diff replaces side's log; both edits + the note appear.
  await harness.waitForText("diffing main → side");
  await harness.waitForText("git diff main side");
  await harness.waitForText("side.txt");
  // The sidebar indicator rides the commits panel title.
  expect(harness.screen()).toContain("Commits · diff @ main");

  // esc releases the mark; side's normal log view returns.
  await harness.press("ESCAPE");
  await harness.waitForText("exited diffing mode");
  await harness.waitForText("side — recent commits");
  expect(harness.screen()).not.toContain("Commits · diff @ main");
});

test("swap direction swaps the endpoints; exit via the menu", async () => {
  const repo = seedTwoBranches();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("main work");

  await harness.press("3");
  await harness.type("W");
  await harness.waitForText("diff main");
  await harness.press("RETURN");
  await harness.waitForText("diffing main — select any ref");
  await harness.press("j"); // side selected
  await harness.waitForText("git diff main side");

  // Items while active, cursor on side: diff side · enter ref · swap · exit.
  await harness.type("W");
  await harness.waitForText("swap direction");
  await harness.press("j"); // → enter ref
  await harness.press("j"); // → swap direction
  await harness.press("RETURN");
  await harness.waitForText("diff direction reversed");
  await harness.waitForText("git diff side main");

  await harness.type("W");
  await harness.waitForText("exit diffing mode");
  await harness.press("j");
  await harness.press("j");
  await harness.press("j"); // → exit diffing mode
  await harness.press("RETURN");
  await harness.waitForText("exited diffing mode");
});

test("enter-ref path types any rev; commits panel diffs two commits", async () => {
  const repo = seedTwoBranches();
  const baseShort = repo.git("rev-parse --short HEAD~1").trim();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("main work");

  await harness.press("4"); // commits panel, cursor on "main work"
  await harness.type("W");
  await harness.waitForText("enter ref to diff");
  await harness.press("j"); // diff <sha> → enter ref
  await harness.press("RETURN");
  await harness.waitForText("Diff against ref");
  await harness.type("side");
  await harness.press("RETURN");
  await harness.waitForText("diffing side — select any ref");

  // The selected commit (main work, HEAD) becomes the other side.
  await harness.waitForText("diffing side →");
  await harness.waitForText("side.txt");

  // Moving to the parent commit re-diffs against it.
  await harness.press("j");
  await harness.waitForText(`diffing side → ${baseShort}`);
});
