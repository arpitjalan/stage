/**
 * Giant-diff behavior. Row windowing mounts only near-viewport rows, so
 * diffs that used to kill the app (native TextBuffer allocation at ~20k
 * mounted rows) render whole and scroll instantly. MAX_DIFF_VIEW_LINES is
 * now a CIRCUIT BREAKER (pathological sizes only), and the staging editor
 * opens files it used to refuse.
 */

import { afterEach, expect, test } from "bun:test";
import { MAX_DIFF_VIEW_LINES } from "../src/core/diffs";
import { createFixtureRepo, launchApp, seedBasicRepo, type AppHarness } from "./harness";

let harness: AppHarness | null = null;

afterEach(async () => {
  await harness?.dispose();
  harness = null;
});

function seedHugeDiff(lines: number) {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  const base =
    Array.from({ length: lines }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n";
  repo.write("big.ts", base);
  repo.git("add .");
  repo.git('commit -qm "base"');
  // Change every line: the diff carries ~2×lines hunk-body rows.
  repo.write("big.ts", base.replaceAll("= ", "= 1 + "));
  return repo;
}

test("a 12k-row diff renders WHOLE: no banner, and the very bottom is reachable", async () => {
  const lines = 6000; // ~12k body rows — fatal before windowing, capped after
  const repo = seedHugeDiff(lines);
  harness = await launchApp(repo, { width: 170, height: 40 });
  await harness.waitForText("big.ts");

  const frame = await harness.waitForText("@@", 200);
  expect(frame).not.toContain("diff truncated");
  expect(frame).not.toContain("+≥"); // stats are exact again

  await harness.press("l"); // focus the pane
  await harness.press(">"); // main.last — through ~12k rows of spacer math
  await harness.waitForText(`v${lines - 1} = 1 + ${lines - 1}`, 300);

  // Scrolling back up still resolves real rows, not spacer: the final line
  // must leave the screen and real content must replace it. ("= 1 + 5" alone
  // would be tautological — it is a substring of the bottom rows.)
  await harness.press("b");
  await harness.waitForGone(`v${lines - 1} = 1 + ${lines - 1}`, 200);
  expect(harness.screen()).toContain("= 1 +");
}, 60000);

test("many untracked files render whole in one status view (shared budget uncapped)", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  for (let f = 0; f < 6; f += 1) {
    const body =
      Array.from({ length: 1200 }, (_, i) => `untracked file ${f} line ${i}`).join("\n") + "\n";
    repo.write(`gen-${f}.txt`, body);
  }
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("gen-0.txt");

  await harness.press("1"); // whole-tree status view aggregates all of them
  const frame = await harness.waitForText("@@", 200);
  expect(frame).not.toContain("diff truncated");
  await harness.press("2"); // still alive
  await harness.waitForText("[2] Files");
}, 30000);

test("the staging editor now OPENS a file it used to refuse, windowed", async () => {
  const lines = 2200; // ~4.4k rows: past the old 4k refusal threshold
  const repo = seedHugeDiff(lines);
  harness = await launchApp(repo, { width: 100, height: 24 });
  await harness.waitForText("big.ts");

  await harness.press("RETURN"); // files panel: enter = edit hunks
  await harness.waitForText("Staging: big.ts");
  expect(harness.screen()).not.toContain("file too large");

  await harness.press(">"); // staging.last — cursor to the final row
  await harness.waitForText(`v${lines - 1} = 1 + ${lines - 1}`, 300);

  await harness.press("ESCAPE");
  await harness.waitForGone("Staging: big.ts");
}, 60000);

test("the full-diff escape hatch: banner names the key, M expands, reset re-budgets", async () => {
  const lines = 9000; // ~18k body rows — past the 15k display budget, under 100k
  const repo = seedHugeDiff(lines);
  harness = await launchApp(repo, { width: 170, height: 40 });
  await harness.waitForText("big.ts");

  // The banner shows panel-side, but the key hint is FOCUS-GATED: main.fullDiff
  // lives in the `main` context, and a hint naming a dead key is worse than
  // none — it appears exactly when the key works.
  const banner = await harness.waitForText("diff truncated", 300);
  expect(banner).toContain(`showing ~${MAX_DIFF_VIEW_LINES} of`);
  expect(banner).not.toContain("for the full diff");

  // The tail addition is dropped past the budget cut — even scrolled to the
  // truncated end it is absent (row windowing can only mount rows that exist).
  await harness.press("l"); // focus the pane — the hint (binding-table-derived) appears
  await harness.waitForText("M for the full diff", 300);
  await harness.press(">"); // jump to the truncated end
  expect(harness.screen()).not.toContain(`v${lines - 1} = 1 + ${lines - 1}`);

  // M rebuilds THIS view at the circuit-breaker ceiling: 18k < 100k, nothing
  // truncates, and the previously-hidden tail becomes reachable.
  await harness.press("m", { shift: true });
  await harness.waitForGone("diff truncated", 300);
  await harness.press(">"); // the real bottom is reachable now
  await harness.waitForText(`v${lines - 1} = 1 + ${lines - 1}`, 400);

  // Move selection away (status) and back (files): the hatch is view-scoped, so
  // the rebuilt big.ts view is budgeted again and the banner returns.
  await harness.press("1"); // status panel
  await harness.waitForText("Working tree", 300);
  await harness.press("2"); // back to files → big.ts
  const rebudgeted = await harness.waitForText("diff truncated", 300);
  expect(rebudgeted).not.toContain("for the full diff"); // panel focus — gated
  await harness.press("l"); // focusing the pane re-offers the hatch
  await harness.waitForText("M for the full diff", 300);
}, 120000);

test("the circuit breaker still exists for pathological sizes", async () => {
  // Past MAX_DIFF_VIEW_LINES (~102k rows here) the view truncates with the
  // banner and the staging editor refuses — memory is still whole-file.
  const repo = seedHugeDiff(51000);
  harness = await launchApp(repo, { width: 120, height: 30 });
  await harness.waitForText("big.ts");

  const frame = await harness.waitForText("diff truncated", 400);
  expect(frame).toContain(`showing ~${MAX_DIFF_VIEW_LINES} of`);

  await harness.press("RETURN");
  await harness.waitForText("file too large for the staging editor");
}, 120000);
