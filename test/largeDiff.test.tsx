/**
 * Oversized-diff availability guards: past ~20k rendered rows opentui's
 * native TextBuffer allocation fails and takes the whole app with it
 * (verified 2026-07-12). Display views truncate at MAX_DIFF_VIEW_LINES with
 * a banner; the staging editor refuses to open (space still stages whole).
 * These pin the guards until real row windowing replaces them.
 */

import { afterEach, expect, test } from "bun:test";
import { MAX_DIFF_VIEW_LINES } from "../src/core/diffs";
import { createFixtureRepo, launchApp, seedBasicRepo, type AppHarness } from "./harness";

let harness: AppHarness | null = null;

afterEach(() => {
  harness?.dispose();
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

test("a diff past the row budget renders truncated with a banner instead of dying", async () => {
  const repo = seedHugeDiff(12000); // ~24k body rows — fatal before the guard
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("big.ts");

  const frame = await harness.waitForText("diff truncated", 200);
  expect(frame).toContain(`showing ~${MAX_DIFF_VIEW_LINES} of`);
  expect(frame).toContain("@@"); // the kept rows actually render
  expect(frame).toContain("+≥"); // header stats marked as lower bounds

  // The app is alive and interactive after the render.
  await harness.press("4");
  await harness.waitForText("Author:");
});

test("many medium untracked files share ONE view budget (per-call caps re-created the crash)", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  for (let f = 0; f < 8; f += 1) {
    const body =
      Array.from({ length: 1500 }, (_, i) => `untracked file ${f} line ${i}`).join("\n") + "\n";
    repo.write(`gen-${f}.txt`, body); // 8 × 1500 rows = 12k, triple the budget
  }
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("gen-0.txt");

  await harness.press("1"); // whole-tree status view aggregates all of them
  const frame = await harness.waitForText("diff truncated", 200);
  expect(frame).toContain("files hidden");
  await harness.press("2"); // still alive
  await harness.waitForText("[2] Files");
});

test("the staging editor refuses an oversized file with guidance", async () => {
  const repo = seedHugeDiff(3000); // ~6k body rows: viewable, but not editable
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("big.ts");

  await harness.press("RETURN"); // files panel: enter = edit hunks
  await harness.waitForText("file too large for the staging editor");
  expect(harness.screen()).toContain("space stages it whole");
  expect(harness.screen()).not.toContain("Staging: big.ts");

  // Whole-file staging still works.
  await harness.press(" ");
  await harness.waitForText("staged big.ts");
  expect(harness.repo.git("diff --cached --numstat")).toContain("big.ts");
});
