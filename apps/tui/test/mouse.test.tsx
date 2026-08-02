/**
 * Mouse surface, end to end through the mock-mouse pipeline: clicks select
 * panel rows (and re-target the main pane), clicks focus panes, modal
 * backdrops dismiss, the divider drag sizes the sidebar, and the settings
 * modal's mouse layer (tab clicks, the select-then-activate row protocol,
 * wheel) — previously only verifiable by hand-feeding raw SGR sequences over
 * termctrl. Tests click CONTENT via locateText, never hand-counted
 * coordinates; the divider is the one exception — it draws nothing, so its
 * column is computed from the width the sidebar fraction resolves to.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import { configPath, flushConfigWrites } from "../src/core/config";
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
  restoreConfigHome = claimTempConfigHome("stage-mouse-");
});

afterEach(async () => {
  await harness?.dispose();
  harness = null;
  restoreConfigHome();
});

// Drain the fire-and-forget save chain first: the UI paints its notice from
// React state before the write lands, so a bare read races it under load
// (see the settings.test.tsx copy of this helper).
const savedConfig = async () => {
  await flushConfigWrites();
  return fs.existsSync(configPath()) ? JSON.parse(fs.readFileSync(configPath(), "utf8")) : {};
};

function seedTwoChangedFiles() {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("src/app.ts", "const alpha = 2;\n");
  repo.write("README.md", "# fixture edited\n");
  return repo;
}

test("clicking a files-panel row selects it and the main pane follows", async () => {
  const repo = seedTwoChangedFiles();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("src/app.ts");

  // Rows sort README.md before src/app.ts; the panel opens on row 1.
  await harness.clickText(" README.md");
  await harness.waitForText("1/2");
  // The main pane shows the clicked file's diff (its hunk content).
  await harness.waitForText("# fixture edited");

  await harness.clickText(" src/app.ts");
  await harness.waitForText("2/2");
  await harness.waitForText("const alpha = 2;");
});

test("clicking another panel's row focuses that panel and re-targets the main pane", async () => {
  const repo = seedTwoChangedFiles();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("initial commit");

  await harness.clickText("initial commit");
  // Content followed the click: the main pane shows the commit details.
  await harness.waitForText("Author:");
  // Focus followed too: the commits panel now owns the footer hints.
  await harness.waitForText("r reword");
});

test("modal backdrop dismisses on click; clicks INSIDE the frame do not", async () => {
  const repo = seedTwoChangedFiles();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press("?");
  await harness.waitForText("keyboard reference");

  // Inside the frame: swallowed by stopPropagation, the modal stays.
  await harness.clickText("keyboard reference");
  expect(harness.screen()).toContain("keyboard reference");

  // The backdrop covers the whole screen outside the frame.
  await harness.click(1, 1);
  await harness.waitForGone("keyboard reference");
});

test("settings modal: tab click switches, row clicks select then activate, wheel moves the cursor", async () => {
  const repo = seedTwoChangedFiles();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press(";");
  await harness.waitForText("▌ Theme");

  // Nav pane: click the section's row.
  await harness.clickText("Options");
  await harness.waitForText("▌ Options");

  // Row protocol: first click SELECTS (cursor moves, nothing changes)…
  await harness.clickText("Wrap lines");
  await harness.waitForText("▌ Wrap lines");
  expect((await savedConfig()).gui?.wrap).toBeUndefined();
  // …a click on the already-selected row ACTIVATES (cycles + persists).
  await harness.clickText("Wrap lines");
  await harness.waitForText("off");
  expect((await savedConfig()).gui?.wrap).toBe(false);

  // Theme section: same protocol commits the clicked theme.
  await harness.clickText("Theme");
  await harness.waitForText("▌ Theme");
  await harness.clickText("everforest-light");
  await harness.waitForText("▌   everforest-light"); // selected + previewing, not committed
  expect((await savedConfig()).gui?.theme).toBeUndefined();
  await harness.clickText("everforest-light");
  await harness.waitForText("✓ everforest-light");
  expect((await savedConfig()).gui?.theme).toBe("everforest-light");

  // Wheel over the list moves the cursor (previews as it goes); up = -1 row,
  // which is everforest-dark (the id just before the committed one).
  const at = harness.locateText("▌ ✓ everforest-light");
  await harness.scroll(at.x + 6, at.y, "up");
  await harness.waitForText("▌   everforest-dark");

  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
});

test("clicking the command-log strip focuses it; a panel click takes focus back", async () => {
  const repo = seedTwoChangedFiles();
  harness = await launchApp(repo, { width: 170, commandLog: true });
  await harness.waitForText("commands stage runs appear here");

  await harness.clickText("commands stage runs appear here");
  // The isolated cmdlog context owns the footer now.
  await harness.waitForText("j/k scroll");

  // The pointer wins the other way too: clicking a panel row unfocuses the
  // strip (focusPanel clears cmdlogFocused) and its hints return. Wait for
  // the row first: the strip's empty-state text paints before the async
  // status load lands, so under load README.md may not be on screen yet.
  await harness.waitForText("README.md");
  await harness.clickText(" README.md");
  await harness.waitForText("stage/unstage");
  await harness.waitForGone("j/k scroll");
});

test("a main-pane click never focuses its scrollbox — j with help open scrolls only the modal", async () => {
  // Regression: ScrollBox is focusable by default in opentui, and a focused
  // scrollbox's OWN keypress listener maps j/k/arrows to viewport/5 jumps —
  // a second scroll path behind the app's keyboard dispatch and its modal
  // gate. One click (e.g. selecting a line to copy) armed it permanently.
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write(
    "src/app.ts",
    Array.from(
      { length: 200 },
      (_, i) => `const row${String(i + 1).padStart(3, "0")} = ${i};`,
    ).join("\n") + "\n",
  );
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("src/app.ts");
  await harness.clickText(" src/app.ts"); // select the long diff
  await harness.waitForText("row001");

  // The gesture that used to arm the bug: a click on diff CONTENT.
  const anchor = harness.locateText("row001");
  await harness.clickText("row001");

  await harness.press("?");
  await harness.waitForText("keyboard reference");
  await harness.press("j");
  await harness.press("j");
  await harness.press("j");
  expect(harness.screen()).toContain("keyboard reference");

  // The pane behind must not have moved (viewport/5 per j when focused —
  // three presses would have scrolled row001 clean off the pane, and the
  // leaked offset survives closing the modal).
  await harness.press("ESCAPE");
  await harness.waitForGone("keyboard reference");
  expect(harness.locateText("row001")).toEqual(anchor);
});

test("keys-tab recording ignores clicks and wheel — the capture row cannot be retargeted", async () => {
  const repo = seedTwoChangedFiles();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press(";");
  await harness.waitForText("▌ Theme");
  await harness.clickText("Keys");
  await harness.waitForText("▌ Keys");

  await harness.type("/files.st"); // files.stage/stageAll/stash (never pbfiles.*)
  await harness.press("RETURN"); // keep the filter
  await harness.press("RETURN"); // record the selected (first) row
  const recording = await harness.waitForText("press a key…");
  expect(recording).toContain("▌ files.");

  // A click on ANOTHER row and a wheel must both be ignored mid-recording
  // (retargeting the capture row was a real pre-release bug).
  const before = harness.locateText("▌ files.");
  await harness.clickText("files.stash");
  await harness.scroll(before.x + 4, before.y, "down");
  const still = harness.screen();
  expect(still).toContain("press a key…");
  expect(harness.locateText("▌ files.")).toEqual(before);

  await harness.press("ESCAPE"); // cancel recording — nothing was bound
  await harness.waitForGone("press a key…");
  expect((await savedConfig()).keybinding).toBeUndefined();
});

// 170 wide ⇒ a 30% sidebar of 51 columns, so the divider sits at column 51
// (the sidebar owns 0..50) and the main pane opens at 52. The divider paints
// nothing, so it is the one target these tests address by column.
const DRAG_WIDTH = 170;
const DIVIDER_X = 51;
/** Sidebar bounds at this width: 15%–50% of the terminal, floored at the
 *  30-column chrome minimum (25.5 columns here, so the floor wins). */
const MIN_COLUMNS = 30;
const MAX_COLUMNS = 85;
/** What a drag to `columns` stores: the MIDDLE of that column's fraction
 *  band, capped at the loader's 50%, so the width reloads on the same column
 *  (see ui/lib/sidebarResize.ts). */
const storedFraction = (columns: number) => Math.min((columns + 0.5) / DRAG_WIDTH, 0.5);
/** Where the main pane's header lands, for a sidebar this many wide: the
 *  divider column, then the pane's own left padding. Probed on the HEADER,
 *  not on diff text — split columns re-divide with the pane, so a body row
 *  moves by half the drag. */
const mainPaneHeaderAt = (columns: number) => columns + 2;
const MAIN_HEADER = "UNSTAGED CHANGES";

test("dragging the divider resizes the sidebar and writes the width to config.json", async () => {
  const repo = seedTwoChangedFiles();
  const app = await launchApp(repo, { width: DRAG_WIDTH, height: 40 });
  harness = app;
  await app.waitForText(MAIN_HEADER);

  await app.drag({ x: DIVIDER_X, y: 5 }, { x: DIVIDER_X + 12, y: 5 });

  // The main pane starts 12 columns further right — the sidebar took them.
  await app.waitUntil(
    () => app.locateText(MAIN_HEADER).x === mainPaneHeaderAt(DIVIDER_X + 12),
    "main pane pushed right by the drag",
  );
  expect((await savedConfig()).gui?.sidePanelWidth).toBeCloseTo(storedFraction(DIVIDER_X + 12), 5);
});

test("the divider drag clamps to the sidebar bounds at both ends", async () => {
  const repo = seedTwoChangedFiles();
  const app = await launchApp(repo, { width: DRAG_WIDTH, height: 40 });
  harness = app;
  await app.waitForText(MAIN_HEADER);

  // Past 50% of the terminal the main pane loses the room the diff needs.
  await app.drag({ x: DIVIDER_X, y: 5 }, { x: DRAG_WIDTH - 5, y: 5 });
  await app.waitUntil(
    () => app.locateText(MAIN_HEADER).x === mainPaneHeaderAt(MAX_COLUMNS),
    "width capped at 50%",
  );
  expect((await savedConfig()).gui?.sidePanelWidth).toBeCloseTo(storedFraction(MAX_COLUMNS), 5);

  // …and below the chrome floor the panel titles and badges break up.
  await app.drag({ x: MAX_COLUMNS, y: 5 }, { x: 2, y: 5 });
  await app.waitUntil(
    () => app.locateText(MAIN_HEADER).x === mainPaneHeaderAt(MIN_COLUMNS),
    "width floored at 30 columns",
  );
  expect((await savedConfig()).gui?.sidePanelWidth).toBeCloseTo(storedFraction(MIN_COLUMNS), 5);
});

test("the release that ends a divider drag is not a click on the row underneath", async () => {
  const repo = seedTwoChangedFiles();
  const app = await launchApp(repo, { width: DRAG_WIDTH, height: 40 });
  harness = app;
  // The panel opens on row 1 (README.md sorts first) and the main pane shows it.
  await app.waitForText("1/2");
  await app.waitForText("# fixture edited");

  // Drag left, releasing over the OTHER file's row: a leaked click there
  // would select it (2/2) and retarget the main pane to its diff.
  const row = app.locateText(" src/app.ts");
  await app.drag({ x: DIVIDER_X, y: row.y }, { x: 20, y: row.y });

  await app.waitUntil(
    () => app.locateText(MAIN_HEADER).x === mainPaneHeaderAt(MIN_COLUMNS),
    "the drag itself landed",
  );
  expect(app.screen()).toContain("1/2");
  expect(app.screen()).toContain("# fixture edited");

  // …and the suppression ENDS with the gesture: the next click is a click
  // again. A flag left standing would swallow every row click in the session.
  await app.clickText(" src/app.ts");
  await app.waitForText("2/2");
});

test("a click on the gap is not a resize — it stores no width", async () => {
  const repo = seedTwoChangedFiles();
  const app = await launchApp(repo, { width: DRAG_WIDTH, height: 40 });
  harness = app;
  await app.waitForText(MAIN_HEADER);

  // The stored fraction addresses the terminal, the divider a column: a
  // motionless press must not write the column back and snap the setting.
  await app.click(DIVIDER_X, 5);
  await app.waitUntil(
    () => app.locateText(MAIN_HEADER).x === mainPaneHeaderAt(DIVIDER_X),
    "layout unmoved",
  );
  expect((await savedConfig()).gui?.sidePanelWidth).toBeUndefined();
});

test("half and full screen modes own the sidebar width — the gap does not drag", async () => {
  const repo = seedTwoChangedFiles();
  const app = await launchApp(repo, { width: DRAG_WIDTH, height: 40, screenMode: "half" });
  harness = app;
  await app.waitForText(MAIN_HEADER);
  const header = app.locateText(MAIN_HEADER).x;

  await app.drag({ x: header - 2, y: 5 }, { x: header + 20, y: 5 });

  expect(app.locateText(MAIN_HEADER).x).toBe(header);
  expect((await savedConfig()).gui?.sidePanelWidth).toBeUndefined();
});

test("a right-hand sidebar drags from its own edge, mirrored", async () => {
  const repo = seedTwoChangedFiles();
  const app = await launchApp(repo, { width: DRAG_WIDTH, height: 40, sidebarSide: "right" });
  harness = app;
  await app.waitForText("[2] Files");
  const titleBefore = app.locateText("[2] Files").x;

  // Mirrored: the divider sits below the sidebar's columns, and dragging it
  // LEFT is what grows the panels.
  const dividerX = DRAG_WIDTH - DIVIDER_X - 1;
  await app.drag({ x: dividerX, y: 5 }, { x: dividerX - 12, y: 5 });

  await app.waitUntil(
    () => app.locateText("[2] Files").x === titleBefore - 12,
    "sidebar grew leftwards",
  );
  expect((await savedConfig()).gui?.sidePanelWidth).toBeCloseTo(storedFraction(DIVIDER_X + 12), 5);
});
