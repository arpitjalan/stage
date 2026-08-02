/**
 * `gui.sidebarSide: "right"`: the sidebar row is reversed, nothing else moves.
 *
 * Geometry is asserted by COLUMN (locateText), never by panel presence — a
 * sidebar that failed to move still contains every title it had before. The
 * click test is the one that matters: pane widths are computed from the
 * terminal, but mouse hit-testing reads the LAID-OUT box, so a reversal that
 * broke it would still paint correctly and only misbehave under the mouse.
 */

import { afterEach, expect, test } from "bun:test";
import { createFixtureRepo, launchApp, seedBasicRepo, type AppHarness } from "./harness";

let harness: AppHarness | null = null;

afterEach(async () => {
  await harness?.dispose();
  harness = null;
});

const FILES = "[2] Files";
const BRANCHES = "[3] Branches";
const DIFF_BODY = "const alpha = 2;";
/** 170 wide ⇒ a 30% sidebar of 51 columns, main pane 118 — far enough apart
 *  that no assertion below rides a boundary. */
const WIDTH = 170;

async function launch(side?: "left" | "right") {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("src/app.ts", `${DIFF_BODY}\n`);
  const app = await launchApp(repo, { width: WIDTH, height: 40, sidebarSide: side });
  await app.waitForText("src/app.ts");
  await app.waitForText(DIFF_BODY, 300);
  return app;
}

test("the sidebar sits on the left by default", async () => {
  harness = await launch();
  expect(harness.locateText(FILES).x).toBeLessThan(WIDTH / 2);
  expect(harness.locateText(DIFF_BODY).x).toBeGreaterThan(WIDTH / 2);
});

test("sidebarSide right moves the panels across and the main pane back", async () => {
  harness = await launch("right");
  const files = harness.locateText(FILES).x;
  const branches = harness.locateText(BRANCHES).x;
  // Every panel travels together — one column proves the row reversed, both
  // prove the sidebar stayed a single column of stacked panels.
  expect(files).toBeGreaterThan(WIDTH / 2);
  expect(branches).toBe(files);
  // …and the main pane took the columns the sidebar left behind.
  expect(harness.locateText(DIFF_BODY).x).toBeLessThan(WIDTH / 2);
  // The panel columns hold the panels and nothing of the diff.
  const sidebar = harness.sidebar();
  expect(sidebar).toContain(FILES);
  expect(sidebar).not.toContain(DIFF_BODY);
});

test("the screen modes compose with the reversal — the sidebar grows from ITS edge", async () => {
  harness = await launch("right");
  const normal = harness.locateText(FILES).x;

  // Half: the focused panel takes more columns. It must take them INWARD from
  // the right edge — a reversal conditioned on the screen mode would drop the
  // panels back to column 0 the moment + is pressed.
  await harness.press("+");
  await harness.waitUntil(() => harness!.locateText(FILES).x < normal, "the sidebar grew");
  expect(harness.locateText(FILES).x).toBeGreaterThan(harness.locateText(DIFF_BODY).x);

  // Full: the panel is alone, so there is no main pane left to sit beside.
  await harness.press("+");
  await harness.waitUntil(() => !harness!.screen().includes(DIFF_BODY), "the main pane went");

  // …and the wrap back to normal restores the reversed row, not a left one.
  await harness.press("+");
  await harness.waitUntil(() => harness!.locateText(FILES).x === normal, "back to normal");
  expect(harness.locateText(DIFF_BODY).x).toBeLessThan(WIDTH / 2);
});

test("clicking a right-side panel row still focuses that panel", async () => {
  harness = await launch("right");
  // Focus starts on files; the commits row sits in the moved sidebar, so this
  // press-point only resolves through the reversed layout's real box.
  await harness.clickText("initial commit");
  await harness.waitForText("Author:"); // content followed the click…
  await harness.waitForText("r reword"); // …and so did focus (commits' hints).
});
