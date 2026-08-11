/**
 * expandFocusedSidePanel: the focused panel takes a bigger share of the
 * sidebar's height and the others shrink rather than vanish (lazygit's
 * gui.expandFocusedSidePanel). Default OFF, so the first test here is the
 * regression guard that the stack still holds still without it.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import { configPath, flushConfigWrites } from "../src/core/config";
import {
  claimTempConfigHome,
  createFixtureRepo,
  gotoOption,
  launchApp,
  seedBasicRepo,
  seedCommit,
  type AppHarness,
} from "./harness";

let harness: AppHarness | null = null;
let restoreConfigHome: () => void;

beforeEach(() => {
  restoreConfigHome = claimTempConfigHome("stage-expand-");
});

afterEach(async () => {
  await harness?.dispose();
  harness = null;
  restoreConfigHome();
});

const savedConfig = async () => {
  await flushConfigWrites();
  return fs.existsSync(configPath()) ? JSON.parse(fs.readFileSync(configPath(), "utf8")) : {};
};

/** Enough commits that the commits panel can grow into more rows than its
 *  default share shows — otherwise "it got taller" is unobservable. */
function seedDeepRepo() {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  for (let index = 0; index < 8; index += 1) {
    seedCommit(repo, `f${index}.txt`, `${index}\n`, `commit ${index}`);
  }
  return repo;
}

/** Every geometry test pins its own terminal size. The feature degenerates on
 *  a short one — below ~24 rows every panel pins at Panel's minHeight and the
 *  shares stop being expressible — so inheriting the harness default would let
 *  a change to THAT flip these tests for an unrelated reason. */
const GEOMETRY = { width: 120, height: 34 } as const;

/**
 * Rows a panel occupies in the sidebar, measured off the chrome the panels
 * actually draw: each one opens with a horizontal rule (Panel's top border)
 * and a title row, so a panel runs from its title to the next rule.
 *
 * THROWS when no rule follows, rather than counting to the end of the frame:
 * the last panel in the stack has none, and a silent +2 (the footer row and
 * the trailing "") would be compared against its neighbours as if it were a
 * height. Same rule as sidebarOf's own "throw rather than pass vacuously".
 */
function panelRows(sidebar: string, marker: string): number {
  const lines = sidebar.split("\n");
  const start = lines.findIndex((line) => line.includes(marker));
  if (start < 0) {
    throw new Error(`no panel titled ${marker} in sidebar:\n${sidebar}`);
  }
  const next = lines.findIndex((line, index) => index > start && line.trim().startsWith("───"));
  if (next < 0) {
    throw new Error(`panel ${marker} has no rule after it — not measurable:\n${sidebar}`);
  }
  return next - start;
}

const FILES = "[2] Files";
const BRANCHES = "[3] Branches";
const COMMITS = "[4] Commits";
const STATUS = "[1] Status";

/** The stack with nothing expanded: Files and Commits carry the same registry
 *  share and Branches a smaller one. Every "is it expanded?" question below is
 *  asked against this shape rather than against absolute row counts. */
const atRest = (sidebar: string) =>
  panelRows(sidebar, FILES) === panelRows(sidebar, COMMITS) &&
  panelRows(sidebar, BRANCHES) < panelRows(sidebar, FILES);

test("off (the default): moving focus leaves every panel the height it had", async () => {
  harness = await launchApp(seedDeepRepo(), GEOMETRY);
  await harness.waitForText("commit 7");
  const before = harness.sidebar();
  // Pins the DEFAULT shape too, not just "the two frames agree" — otherwise a
  // change to the registry shares would slip through this guard.
  expect(atRest(before)).toBe(true);

  await harness.press("4");
  await harness.waitUntil(() => harness!.screen().includes("1/9"), "commits panel focused");

  const after = harness.sidebar();
  for (const marker of [STATUS, FILES, BRANCHES, COMMITS]) {
    expect(panelRows(after, marker)).toBe(panelRows(before, marker));
  }
});

test("on: the focused panel grows and its neighbours shrink, both ways", async () => {
  harness = await launchApp(seedDeepRepo(), {
    ...GEOMETRY,
    expandFocusedPanel: true,
    expandedPanelWeight: 3,
  });
  await harness.waitForText("commit 7");

  // Boot focus is the files panel, so it starts as the expanded one.
  const filesFocused = harness.sidebar();
  expect(panelRows(filesFocused, FILES)).toBeGreaterThan(panelRows(filesFocused, COMMITS));

  await harness.press("4");
  // The predicate IS the geometry: the position marker lands in the same tick
  // as the press, so waiting on it would not be waiting for the relayout.
  await harness.waitUntil(
    () => panelRows(harness!.sidebar(), COMMITS) > panelRows(harness!.sidebar(), FILES),
    "commits panel expanded",
  );
  const commitsFocused = harness.sidebar();
  // Not just relative to its neighbours — the panel itself gained rows, and
  // the one that lost focus gave them up.
  expect(panelRows(commitsFocused, COMMITS)).toBeGreaterThan(panelRows(filesFocused, COMMITS));
  expect(panelRows(commitsFocused, FILES)).toBeLessThan(panelRows(filesFocused, FILES));
  // Grown, not soloed: every other panel is still on screen (this is the whole
  // difference from screen mode's +).
  expect(commitsFocused).toContain(BRANCHES);
  expect(commitsFocused).toContain("[5] Stash");

  await harness.press("2");
  await harness.waitUntil(
    () => panelRows(harness!.sidebar(), FILES) > panelRows(harness!.sidebar(), COMMITS),
    "files panel expanded again",
  );
});

test("on: the grown panel mounts rows into the room it gained", async () => {
  harness = await launchApp(seedDeepRepo(), {
    ...GEOMETRY,
    expandFocusedPanel: true,
    expandedPanelWeight: 3,
  });
  await harness.waitForText("commit 7");
  // The oldest commit is out of reach at the default share and inside it once
  // the panel grows: the extra rows carry CONTENT, which a row count alone
  // cannot tell apart from blank space.
  expect(harness.sidebar()).not.toContain("initial commit");

  await harness.press("4");
  await harness.waitUntil(
    () => harness!.sidebar().includes("initial commit"),
    "the oldest commit reached the grown panel",
  );
});

test("on: status never expands — it has nothing more to show", async () => {
  harness = await launchApp(seedDeepRepo(), {
    ...GEOMETRY,
    expandFocusedPanel: true,
    expandedPanelWeight: 3,
  });
  await harness.waitForText("commit 7");
  const before = panelRows(harness.sidebar(), STATUS);

  // Through an expanded panel first, so the assertion below is watching the
  // feature work rather than watching a stack that never moves.
  await harness.press("4");
  await harness.waitUntil(
    () => panelRows(harness!.sidebar(), COMMITS) > panelRows(harness!.sidebar(), FILES),
    "commits panel expanded",
  );
  await harness.press("1");
  await harness.waitUntil(() => atRest(harness!.sidebar()), "the stack is back at rest");
  // A fixed-height panel: expanding it would pay rows for blank space.
  expect(panelRows(harness.sidebar(), STATUS)).toBe(before);
});

test("on: reading a diff keeps the panel it came from expanded", async () => {
  harness = await launchApp(seedDeepRepo(), {
    ...GEOMETRY,
    expandFocusedPanel: true,
    expandedPanelWeight: 3,
  });
  await harness.waitForText("commit 7");
  await harness.press("4");
  await harness.waitUntil(
    () => panelRows(harness!.sidebar(), COMMITS) > panelRows(harness!.sidebar(), FILES),
    "commits panel expanded",
  );
  const focused = panelRows(harness.sidebar(), COMMITS);

  // enter moves focus to the main pane. The sidebar must NOT snap back to its
  // default shares, or every enter/escape would reshuffle five panel heights.
  await harness.press("RETURN");
  // Waits on MAIN-PANE content: "commit 7" is already in the sidebar, so
  // waiting for that would not prove a diff ever opened.
  await harness.waitForText("f7.txt");
  expect(panelRows(harness.sidebar(), COMMITS)).toBe(focused);
  // Held at the EXPANDED size, not merely held: with the feature off both
  // reads agree too, and this is what tells the two apart.
  expect(panelRows(harness.sidebar(), COMMITS)).toBeGreaterThan(
    panelRows(harness.sidebar(), FILES),
  );
});

test("on: a tab swap inside the expanded slot changes no height", async () => {
  harness = await launchApp(seedDeepRepo(), {
    ...GEOMETRY,
    expandFocusedPanel: true,
    expandedPanelWeight: 3,
  });
  await harness.waitForText("commit 7");
  await harness.press("4");
  await harness.waitUntil(
    () => panelRows(harness!.sidebar(), COMMITS) > panelRows(harness!.sidebar(), FILES),
    "commits panel expanded",
  );
  const before = panelRows(harness.sidebar(), COMMITS);

  await harness.press("]"); // Commits → Reflog, the same slot
  // Waits on a REFLOG-only row: both tab titles are always drawn, so waiting
  // for the word "Reflog" is satisfied before the press even lands.
  await harness.waitForText("commit: commit 7");
  // Focus is now on `reflog`, whose slot is `commits` — the expansion has to
  // follow the SLOT or the panel would snap back here.
  expect(panelRows(harness.sidebar(), COMMITS)).toBe(before);
  expect(panelRows(harness.sidebar(), COMMITS)).toBeGreaterThan(
    panelRows(harness.sidebar(), FILES),
  );
});

test("on: clicking a row in an unfocused panel still selects that row", async () => {
  // The regression this feature introduced: focusing on mouse-DOWN re-laid the
  // sidebar out before the release arrived, so the release landed on a
  // different renderable and the row's click gate read it as a drag.
  harness = await launchApp(seedDeepRepo(), {
    ...GEOMETRY,
    expandFocusedPanel: true,
    expandedPanelWeight: 3,
  });
  await harness.waitForText("commit 7");
  // Files is focused and expanded; the commits panel sits below it, so
  // focusing commits moves every one of its rows up.
  await harness.slowClickText("commit 5");
  await harness.waitUntil(
    () => panelRows(harness!.sidebar(), COMMITS) > panelRows(harness!.sidebar(), FILES),
    "commits panel focused and expanded",
  );
  // "commit 5" is the third row (7, 6, 5) — the click must land on the row the
  // pointer was over, not on whatever moved under it.
  expect(harness.screen()).toContain("3/9");
});

test("the settings row cycles off → multipliers → off and persists both keys", async () => {
  harness = await launchApp(seedDeepRepo(), GEOMETRY);
  await harness.waitForText("commit 7");

  await harness.press(";");
  await harness.waitForText("Settings");
  await harness.press("TAB");
  await harness.waitForText("Expand focused panel");
  // Scoped to the row: "off" is on three other rows of this tab.
  const rowValue = () =>
    harness!
      .screen()
      .split("\n")
      .find((line) => line.includes("Expand focused panel")) ?? "";
  expect(rowValue()).toContain("off");
  await gotoOption(harness, "Expand focused panel");

  await harness.press("l"); // off → 1.5×
  await harness.waitUntil(() => rowValue().includes("1.5×"), "row reads 1.5×");
  expect((await savedConfig()).gui?.expandFocusedSidePanel).toBe(true);
  expect((await savedConfig()).gui?.expandedSidePanelWeight).toBe(1.5);

  await harness.press("l"); // 1.5× → 2×
  await harness.waitUntil(() => rowValue().includes("2×"), "row reads 2×");
  expect((await savedConfig()).gui?.expandedSidePanelWeight).toBe(2);

  await harness.press("h");
  await harness.waitUntil(() => rowValue().includes("1.5×"), "row reads 1.5× again");
  await harness.press("h"); // 1.5× → off
  await harness.waitUntil(() => rowValue().includes("off"), "row reads off");
  const saved = await savedConfig();
  expect(saved.gui?.expandFocusedSidePanel).toBe(false);
  // Turning it off leaves the weight in the file — the off branch writes only
  // the flag, so a hand-edited or imported multiplier is not clobbered by a
  // trip through the settings row.
  expect(saved.gui?.expandedSidePanelWeight).toBe(1.5);

  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
});

test("the settings row applies live, without a restart", async () => {
  harness = await launchApp(seedDeepRepo(), GEOMETRY);
  await harness.waitForText("commit 7");
  await harness.press("4");
  await harness.waitUntil(() => atRest(harness!.sidebar()), "nothing expanded yet");

  await harness.press(";");
  await harness.waitForText("Settings");
  await harness.press("TAB");
  await harness.waitForText("Expand focused panel");
  await gotoOption(harness, "Expand focused panel");
  await harness.press("l");
  await harness.press("l"); // off → 1.5× → 2×
  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");

  // Focus returned to the commits panel it was on, now expanded.
  await harness.waitUntil(
    () => panelRows(harness!.sidebar(), COMMITS) > panelRows(harness!.sidebar(), FILES),
    "commits panel grew live",
  );
});
