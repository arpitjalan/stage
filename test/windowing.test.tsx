/**
 * Windowed sidebar panels (PANEL_DEFS.windowed): the files and commits panels
 * mount only the viewport∪cursor row windows instead of every row, so scrolling
 * a repo-sized list costs CPU per VISIBLE row, not per total row. These tests
 * guard the two ways windowing bites a TUI:
 *   - a deep-scrolled cursor must paint the correct rows at the BOTTOM (blank
 *     window + spacer-math bugs), in flat AND tree mode, and
 *   - a list that SHRINKS under a deep cursor (filter narrowing) must clamp
 *     instead of painting one all-spacer blank frame.
 * The existing frame-asserting suites are the regression net that windowed
 * rendering stays pixel-identical to the unwindowed list; these add the deep
 * cases those small fixtures never reach.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  createFixtureRepo,
  launchApp,
  seedBasicRepo,
  seedCommit,
  type AppHarness,
} from "./harness";

let harness: AppHarness | null = null;

// Substring filter semantics (no fff fuzzy ranking / cursor-reset-to-top), so
// the narrowed set and the restored cursor are deterministic — same reason
// filter.test.tsx pins it.
beforeEach(() => {
  process.env["STAGE_NO_FFF"] = "1";
});

afterEach(async () => {
  delete process.env["STAGE_NO_FFF"];
  await harness?.dispose();
  harness = null;
});

/** id → zero-padded 2-digit, so lexical order IS numeric order (f00 < … < f89). */
function pad(n: number) {
  return n.toString().padStart(2, "0");
}

/** A repo with `count` untracked files, optionally under `dir/` (for tree mode). */
function seedManyFiles(count: number, dir = ""): { repo: ReturnType<typeof createFixtureRepo> } {
  const repo = createFixtureRepo();
  seedBasicRepo(repo); // committed README.md + src/app.ts stay CLEAN (absent from Files)
  for (let i = 0; i < count; i += 1) {
    repo.write(`${dir}f${pad(i)}.txt`, `content ${i}\n`);
  }
  return { repo };
}

test("files: jump-to-last paints the bottom rows of an 90-file list (no blank window)", async () => {
  const { repo } = seedManyFiles(90);
  harness = await launchApp(repo, { width: 120, height: 34 });
  await harness.waitForText(".? f00.txt"); // data loaded — real rows, not chrome

  await harness.press("2"); // focus Files
  await harness.press(">"); // jump to last (list.last)

  await harness.waitForText(".? f89.txt");
  // The cursor row is ALWAYS mounted under windowing, so f89 can be in the
  // frame BEFORE the viewport scrolls (contention-timing race, caught in the
  // sharded suite). The settled state is the top row leaving the frame.
  const frame = await harness.waitForGone(".? f00.txt");
  // The bottom RUN is contiguous and correct — a spacer-math slip would drop or
  // misplace rows adjacent to the cursor even if f89 itself showed.
  expect(frame).toContain(".? f88.txt");
  expect(frame).toContain(".? f87.txt");
  expect(frame).not.toContain(".? f10.txt");
  // Position marker proves the cursor really sits on the last of all 90.
  expect(frame).toContain("90/90");
});

test("files: a filter that shrinks the list under a deep cursor clamps, never blanks", async () => {
  const { repo } = seedManyFiles(90);
  harness = await launchApp(repo, { width: 120, height: 34 });
  await harness.waitForText(".? f00.txt");

  await harness.press("2");
  await harness.press(">"); // cursor at index 89 (f89.txt)
  await harness.waitForText("90/90");

  // "f8" substring narrows to f80..f89 (10 rows) — the list collapses far below
  // the deep-scrolled cursor. The render before restoreSelection re-clamps sees
  // a stale index 89 against 10 items; clampIndex in WindowedRows must keep the
  // window in range instead of painting one all-spacer blank frame.
  await harness.press("/");
  await harness.type("f8");
  await harness.press("RETURN"); // apply, back to the list

  await harness.waitForText(".? f89.txt");
  // Same settle rule as above: wait out the scroll, not just the cursor mount.
  const frame = await harness.waitForGone(".? f00.txt");
  // The cursor end of the narrowed set renders as a real contiguous run — the
  // shrink didn't blank the window. (f80..f84 sit ABOVE the small viewport with
  // the cursor pinned to the bottom, exactly as the unwindowed list would.)
  expect(frame).toContain(".? f88.txt");
  expect(frame).toContain(".? f85.txt");
  // Filtered-away rows (no "f8" substring) are gone entirely.
  expect(frame).not.toContain(".? f00.txt");
  expect(frame).not.toContain(".? f79.txt");
  // Cursor restored onto its item (f89.txt), last of the 10-row set.
  expect(frame).toContain("10/10");
});

test("files tree mode: jump-to-last paints the bottom of a windowed tree", async () => {
  const { repo } = seedManyFiles(90, "pkg/");
  harness = await launchApp(repo, { width: 120, height: 34 });
  await harness.waitForText("f00.txt");

  await harness.press("2"); // focus Files
  await harness.press("`"); // flat → tree: "pkg/" dir row + 90 expanded children
  await harness.waitForText("pkg/");
  await harness.press(">"); // jump to last child

  await harness.waitForText("f89.txt");
  // Settle rule (see the flat test): the cursor mounts before the scroll lands.
  const frame = await harness.waitForGone("f00.txt");
  expect(frame).toContain("f88.txt");
  expect(frame).toContain("f87.txt");
  expect(frame).toContain("91/91"); // dir row + 90 files
});

test("commits: jump-to-last paints the oldest commits at the bottom of an 85-deep log", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo); // first commit — not asserted (its subject can truncate)
  for (let i = 0; i < 84; i += 1) {
    seedCommit(repo, `log.txt`, `rev ${i}\n`, `L${pad(i)}`); // short subjects never truncate
  }
  harness = await launchApp(repo, { width: 120, height: 34 });
  await harness.waitForText("L83"); // newest at the top — the log loaded

  await harness.press("4"); // focus Commits
  await harness.press(">"); // jump to last (oldest)

  await harness.waitForText("L00");
  // Settle rule (see the flat test): the cursor mounts before the scroll lands.
  const frame = await harness.waitForGone("L83");
  // The oldest few sit at the bottom, contiguous.
  expect(frame).toContain("L01");
  expect(frame).toContain("L02");
  expect(frame).not.toContain("L70");
  // 84 seeded + the initial commit = 85, cursor on the last.
  expect(frame).toContain("85/85");
});

test("range-select across unmounted windows: the verb acts on items, not mounts", async () => {
  // Files+commits are the FIRST panels combining rangeSelect with windowed —
  // the span here runs 90 rows, far past the 40-row overscan, so most of it is
  // spacer territory. The verb must act on the ITEM span (and the marker count
  // stay truthful) regardless of what happens to be mounted.
  const { repo } = seedManyFiles(90);
  harness = await launchApp(repo);
  await harness.waitForText(".? f00.txt");

  await harness.press("2");
  await harness.press(">"); // cursor f89 (index 89)
  await harness.waitForText("90/90");
  // On the files panel `v` is view-cycle (dispatch precedence, see keys.ts);
  // shift+K anchors AND extends the range. 69 extends put the anchor (f89)
  // far outside the cursor's viewport∪overscan window — spacer territory.
  for (let i = 0; i < 69; i += 1) {
    await harness.press("K", { shift: true });
  }
  await harness.waitForText("70 selected");

  await harness.press(" "); // stage the whole span
  await harness.waitForText("70 staged");
  const staged = repo.git("diff --cached --name-only").trim().split("\n").filter(Boolean);
  expect(staged.length).toBe(70);
  expect(staged).toContain("f20.txt"); // cursor end of the span
  expect(staged).toContain("f89.txt"); // anchor end — was unmounted when staged
  expect(staged).not.toContain("f19.txt"); // just outside the span
});
