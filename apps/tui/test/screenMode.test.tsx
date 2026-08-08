/**
 * Screen modes (lazygit's +/_): grow whatever holds focus. Four behaviors the
 * layout has to get right — a grown sidebar shows the focused panel's slot
 * ALONE and actually widens, a grown MAIN pane hides the sidebar and actually
 * reclaims its columns, the cycle wraps so one key always gets back out, and a
 * grown mode NEVER leaves the body empty.
 *
 * Geometry is asserted through locateText, not by eye: panel-title presence
 * alone cannot tell "the sidebar is 50% wide" from "the sidebar is soloed at
 * its normal width", and both mutations survived an earlier version of this
 * file. Every mode change resizes the main pane, which rebuilds its content
 * exactly as a terminal resize does, so content is waited for, never read
 * straight off the frame after a press.
 */

import { afterEach, expect, test } from "bun:test";
import { createFixtureRepo, launchApp, seedBasicRepo, seedCommit } from "./harness";
import type { AppHarness } from "./harness";

let harness: AppHarness | null = null;

afterEach(async () => {
  await harness?.dispose();
  harness = null;
});

/** Panel titles carry their jump badge, so these can't be matched by a main-pane
 *  header (which repeats the panel's plain name) or by file content. */
const BRANCHES = "[3] Branches";
const COMMITS = "[4] Commits";
const FILES = "[2] Files";
const STASH = "[5] Stash";
/** The fixture's one worktree change — proof the main pane is rendering. */
const DIFF_BODY = "const alpha = 2;";
/** The files panel's focused position marker (the fixture has exactly one
 *  changed file), right-aligned in the sidebar: its column IS the sidebar's
 *  width, which is what half actually changes. */
const SIDEBAR_MARKER = "1/1";
/** The main pane header's right-aligned counts. TWO spaces — the files panel's
 *  own row writes "+1 -8" with one, and locateText takes the first row that
 *  matches. Its column is the pane's RIGHT edge, which stays pinned to the
 *  terminal only if a hidden sidebar's columns are genuinely reclaimed. */
const MAIN_STATS = "+1  -8";

/** Terminal 170 wide ⇒ sidebar 51 (30%) in normal and 85 in half, so the
 *  marker's column separates the two by ~34 cells — no near-miss to tune. */
const WIDTH = 170;

async function launchWithDiff(options: { screenMode?: "normal" | "half" | "full" } = {}) {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("src/app.ts", `${DIFF_BODY}\n`);
  const app = await launchApp(repo, { width: WIDTH, height: 40, ...options });
  await app.waitForText("src/app.ts");
  return app;
}

test("+ solos the focused slot and widens the sidebar, then hides the main pane", async () => {
  harness = await launchWithDiff();
  const normal = harness.screen();
  expect(normal).toContain(FILES);
  expect(normal).toContain(BRANCHES);
  const normalMarker = harness.locateText(SIDEBAR_MARKER).x;

  // half: the files slot is alone AND the sidebar is genuinely wider — the
  // marker rides the sidebar's right edge, so its column is the width.
  await harness.press("+");
  await harness.waitUntil(() => !harness!.screen().includes(BRANCHES), "branches panel hidden");
  await harness.waitForText(DIFF_BODY, 150);
  const half = harness.screen();
  expect(half).toContain(FILES);
  expect(half).not.toContain(COMMITS);
  expect(half).not.toContain(STASH);
  expect(harness.locateText(SIDEBAR_MARKER).x).toBeGreaterThan(normalMarker + 20);

  // full: the main pane goes too.
  await harness.press("+");
  await harness.waitForGone(DIFF_BODY, 150);
  expect(harness.screen()).toContain(FILES);

  // Wrapping (probed against lazygit 0.58.1): the third + is back to normal.
  await harness.press("+");
  await harness.waitUntil(() => harness!.screen().includes(BRANCHES), "stack restored");
  await harness.waitForText(DIFF_BODY, 150);
  expect(harness.screen()).toContain(STASH);
  expect(harness.locateText(SIDEBAR_MARKER).x).toBe(normalMarker);
});

test("_ cycles the other way: full first, then half, then normal", async () => {
  harness = await launchWithDiff();

  // Backwards from normal is FULL, not half — the main pane goes in one press.
  await harness.press("_");
  await harness.waitForGone(DIFF_BODY, 150);
  expect(harness.screen()).toContain(FILES);
  expect(harness.screen()).not.toContain(BRANCHES);

  // Then half: the main pane is back, the slot is still alone.
  await harness.press("_");
  await harness.waitForText(DIFF_BODY, 150);
  expect(harness.screen()).not.toContain(BRANCHES);

  await harness.press("_");
  await harness.waitUntil(() => harness!.screen().includes(BRANCHES), "back to normal");
});

test("with the main pane focused, a grown mode hides the sidebar and hands it the columns", async () => {
  harness = await launchWithDiff();
  await harness.waitForText(DIFF_BODY, 150);
  const stats = harness.locateText(MAIN_STATS).x;

  await harness.press("0"); // focus the diff pane
  await harness.press("+");
  await harness.waitUntil(() => !harness!.screen().includes(FILES), "sidebar hidden");
  await harness.waitForText(DIFF_BODY, 150);
  expect(harness.screen()).not.toContain(BRANCHES);
  // The pane must RECLAIM the sidebar's columns, not merely slide left: its
  // right edge stays pinned to the terminal. A pane still sized for a visible
  // sidebar would pull these counts ~50 cells in.
  expect(harness.locateText(MAIN_STATS).x).toBeGreaterThanOrEqual(stats);

  // A SECOND press must not blank the body: half and full are the same state
  // once main holds focus, so the pane has to survive both.
  await harness.press("+");
  await harness.waitForText(DIFF_BODY, 150);
  expect(harness.screen()).not.toContain(FILES);

  // Focus is what the mode follows: back on a panel, the same mode re-grows the
  // SIDEBAR, with that slot alone.
  await harness.press("ESCAPE");
  await harness.waitUntil(() => harness!.screen().includes(FILES), "sidebar back");
  expect(harness.screen()).not.toContain(BRANCHES);
});

test("config screenMode seeds the starting mode", async () => {
  harness = await launchWithDiff({ screenMode: "full" });
  const booted = harness.screen();
  expect(booted).toContain(FILES);
  expect(booted).not.toContain(BRANCHES); // grown before the first keypress
  expect(booted).not.toContain(DIFF_BODY);

  // Still a live cycle, not a frozen layout.
  await harness.press("+");
  await harness.waitUntil(() => harness!.screen().includes(BRANCHES), "cycles from the seed");
});

test("the focused command log keeps its own + (lazygit's extras panel does too)", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("src/app.ts", `${DIFF_BODY}\n`);
  harness = await launchApp(repo, { width: WIDTH, height: 40, commandLog: true });
  await harness.waitForText("src/app.ts");

  await harness.type("@");
  await harness.waitForText("focus command log");
  await harness.press("j");
  await harness.press("RETURN");
  await harness.waitForText("top/bottom"); // the isolated cmdlog footer

  // The strip stays put; what grows is the panel behind it.
  await harness.press("+");
  await harness.waitUntil(
    () => !harness!.screen().includes(BRANCHES),
    "panels grew behind the log",
  );
  expect(harness.screen()).toContain("top/bottom");
});

test("the staging editor keeps its own +, and it maximizes the editor", async () => {
  harness = await launchWithDiff();

  await harness.press("RETURN"); // the staging editor — an isolated key context
  await harness.waitForText("Staging: src/app.ts");
  expect(harness.screen()).toContain(FILES);

  // Isolated contexts swallow their whole chain, so this proves the row was
  // spread into `staging` rather than inherited from global.
  await harness.press("+");
  await harness.waitUntil(() => !harness!.screen().includes(FILES), "sidebar hidden in staging");
  await harness.waitForText(DIFF_BODY, 150);
  expect(harness.screen()).toContain("Staging: src/app.ts"); // still the editor, just wider
});

test("a slot showing a non-focused tab still renders — no empty sidebar", async () => {
  // focus and a slot's ACTIVE TAB can disagree: the rebase-plan editor is
  // reachable from the branches panel but its exit hard-codes focus back to
  // "commits", whatever tab that slot happens to be on. Gating the solo render
  // on the raw id instead of the SLOT matches nothing here and paints an empty
  // sidebar — the whole screen in full mode.
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  seedCommit(repo, "a.txt", "a\n", "commit alpha");
  repo.git("branch feature");
  seedCommit(repo, "b.txt", "b\n", "commit beta");
  harness = await launchApp(repo, { width: WIDTH, height: 30 });
  await harness.waitForText("commit beta");

  await harness.press("4"); // commits slot — 3 commits, so its marker is 1/3
  await harness.waitForText("1/3", 150);
  await harness.press("]"); // → Reflog, so the slot's tab is no longer "commits"
  await harness.waitForText("Commits Reflog", 150);

  await harness.press("3");
  await harness.waitForText("1/2", 150);
  // The cursor must be on FEATURE, and which row that is is not fixed: both
  // fixture commits usually land in the same second, so -committerdate ties and
  // breaks alphabetically (feature, main). On a slow box they land in different
  // seconds, main sorts first, and `r` on the checked-out branch returns a
  // notice with NO menu — a wait that then burns its whole budget on something
  // that was never coming. Step until the menu appears (flows.cherryPick's
  // idiom for the same tie).
  for (let row = 0; row < 2; row += 1) {
    try {
      await harness.press("r");
      await harness.waitForText("Rebase main onto feature", 40);
      break;
    } catch {
      await harness.press("j");
    }
  }
  await harness.waitForText("Rebase main onto feature", 150);
  await harness.press("j"); // interactive rebase
  await harness.press("RETURN");
  await harness.waitForText("Rebase plan:", 150);
  await harness.press("ESCAPE"); // exits with focus forced to "commits"
  await harness.waitForGone("Rebase plan:", 150);

  await harness.press("+");
  // The focused SLOT renders — showing Reflog, the tab it is actually on.
  await harness.waitUntil(() => !harness!.screen().includes(BRANCHES), "sidebar grown");
  expect(harness.screen()).toContain("Commits Reflog");
  // No per-test timeout: the runner's ceiling is now DERIVED from the harness
  // wait budget (test-parallel.sh), and a hand-set one here would cap this
  // below it — which is what the 60s override was compensating for.
});

/** Split renders the two sides side by side, so ONE frame row holds both texts;
 *  stack puts them on separate rows. The only layout probe the char frame
 *  affords — panel widths say nothing about which layout resolved. */
function sidesShareARow(frame: string): boolean {
  return frame
    .split("\n")
    .some((row) => row.includes("const alpha = 1;") && row.includes("const alpha = 99;"));
}

/** 130 cols: normal pane ~90 (stack), maximized 130 (split). The fixture's
 *  8 deletions + 2 additions give a range that can span the sides. */
async function launchForLayoutFlip() {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("src/app.ts", "const alpha = 99;\nconst bravo = 99;\n");
  const app = await launchApp(repo, { width: 130, height: 26 });
  await app.waitForText("src/app.ts");
  await app.press("0"); // focus the pane
  await app.waitForText("const alpha = 1;", 150);
  await app.press("v"); // select mode
  await app.press("v"); // anchor
  return app;
}

test("a cross-side range pins the layout — + cannot flip it away", async () => {
  harness = await launchForLayoutFlip();
  // Past the 8 deletions onto an addition: the range now spans both sides,
  // which split cannot represent at all.
  for (let index = 0; index < 10; index += 1) {
    await harness.press("j");
  }
  await harness.waitForText("const alpha = 99;", 150);
  expect(sidesShareARow(harness.screen())).toBe(false); // stack, as launched

  await harness.press("+");
  await harness.waitUntil(() => !harness!.screen().includes("[2] Files"), "pane maximized");
  // Maximized to 130 columns, which auto would resolve as split — the pin holds
  // it in stack instead, and the selection lives.
  expect(sidesShareARow(harness.screen())).toBe(false);
  expect(harness.screen()).not.toContain("select closed");

  // Releasing the anchor releases the pin: split arrives with no keypress of
  // its own, because the width already justified it.
  await harness.press("v");
  await harness.waitUntil(() => sidesShareARow(harness!.screen()), "layout re-resolves");
});

test("a same-side range is NOT pinned — it survives the flip, so let it flip", async () => {
  harness = await launchForLayoutFlip();
  for (let index = 0; index < 6; index += 1) {
    await harness.press("j"); // still inside the deletions
  }
  await harness.press("+");
  await harness.waitUntil(() => sidesShareARow(harness!.screen()), "flipped to split");
  expect(harness.screen()).not.toContain("select closed");
});

test("a full-screen round trip keeps the main pane's scroll position", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  // Long enough that the pane scrolls and the tail is off-screen at row 0.
  const lines = Array.from({ length: 120 }, (_, index) => `const line${index} = ${index};`);
  repo.write("src/app.ts", `${lines.join("\n")}\n`);
  harness = await launchApp(repo, { width: WIDTH, height: 40 });
  await harness.waitForText("src/app.ts");

  await harness.press("0"); // focus the pane
  await harness.pressUntil(">", () => harness!.screen().includes("const line119"), "scroll to end");
  expect(harness.screen()).not.toContain("const line0 = 0;");

  // esc → panel focus, then + + + walks half → full → normal. Only FULL
  // unmounts the pane (scroll lives on the renderable); the round trip must
  // bring the position back with it.
  await harness.press("ESCAPE");
  // The marker renders only while a PANEL holds focus, so it is the settle
  // signal: pressing into the re-laying-out pane loses the keystroke outright.
  await harness.waitUntil(() => harness!.screen().includes(SIDEBAR_MARKER), "panel focused");
  await harness.press("+"); // half
  await harness.waitUntil(() => !harness!.screen().includes(BRANCHES), "sidebar grown");
  await harness.press("+"); // full — the pane unmounts here
  await harness.waitForGone("const line119", 150);
  await harness.press("+"); // normal — and it remounts
  await harness.waitUntil(() => harness!.screen().includes(BRANCHES), "back to normal");
  await harness.waitForText("const line119", 150);
  expect(harness.screen()).not.toContain("const line0 = 0;");
});
