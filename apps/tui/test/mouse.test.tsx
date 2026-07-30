/**
 * Mouse surface, end to end through the mock-mouse pipeline: clicks select
 * panel rows (and re-target the main pane), clicks focus panes, modal
 * backdrops dismiss, and the settings modal's mouse layer (tab clicks, the
 * select-then-activate row protocol, wheel) — previously only verifiable by
 * hand-feeding raw SGR sequences over termctrl. Tests click CONTENT via
 * locateText, never hand-counted coordinates.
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

  await harness.press(",");
  await harness.waitForText("[ theme ]");

  // Tab bar: click the options label.
  await harness.clickText("options");
  await harness.waitForText("[ options ]");

  // Row protocol: first click SELECTS (cursor moves, nothing changes)…
  await harness.clickText("Wrap lines");
  await harness.waitForText("▌ Wrap lines");
  expect((await savedConfig()).gui?.wrap).toBeUndefined();
  // …a click on the already-selected row ACTIVATES (cycles + persists).
  await harness.clickText("Wrap lines");
  await harness.waitForText("off");
  expect((await savedConfig()).gui?.wrap).toBe(false);

  // Theme tab: same protocol commits the clicked theme.
  await harness.clickText(" theme  ");
  await harness.waitForText("[ theme ]");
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

  await harness.press(",");
  await harness.waitForText("[ theme ]");
  await harness.clickText(" keys  ");
  await harness.waitForText("[ keys ]");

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
