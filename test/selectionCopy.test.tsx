/**
 * Mouse drag-select → clipboard: the renderer's native selection ends in one
 * "selection" event on mouse-up; stage copies it (OSC 52) and notices. The
 * highlight is left standing, plain clicks stay silent, and a drag-END is
 * not a click — releasing over a panel row or a modal backdrop must not
 * trigger their click actions.
 */

import { afterEach, expect, test } from "bun:test";
import { createFixtureRepo, launchApp, seedBasicRepo, type AppHarness } from "./harness";

let harness: AppHarness | null = null;

afterEach(() => {
  harness?.dispose();
  harness = null;
});

/** A committed clean file so the explorer file view has stable content. */
function seedContentRepo() {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  const lines = Array.from({ length: 30 }, (_, i) => `line ${String(i + 1).padStart(2, "0")}`);
  repo.write("zz.txt", lines.join("\n") + "\n");
  repo.git("add zz.txt");
  repo.git('commit -m "add zz"');
  return repo;
}

async function openFileView(app: AppHarness) {
  await app.waitForText("[2] Files");
  await app.press("6");
  await app.waitForText("▸  src/");
  await app.press(">");
  await app.waitForText("zz.txt (file)");
  await app.waitForText("line 01");
}

test("a multi-row drag copies and notices the line count", async () => {
  const repo = seedContentRepo();
  harness = await launchApp(repo, { width: 170 });
  await openFileView(harness);

  const at = harness.locateText("line 01");
  await harness.setup.mockMouse.drag(at.x, at.y, at.x + 4, at.y + 2);
  await harness.waitForText("copied 3 lines");
});

test("a within-line drag copies one line; a plain click stays silent", async () => {
  const repo = seedContentRepo();
  harness = await launchApp(repo, { width: 170 });
  await openFileView(harness);

  const at = harness.locateText("line 02");
  await harness.setup.mockMouse.drag(at.x, at.y, at.x + 3, at.y);
  await harness.waitForText("copied 1 line");

  // A plain click is a zero-width selection: no copy. The standing notice
  // must be a DIFFERENT count than a buggy click would produce, or this
  // assertion proves nothing (review-caught) — so re-drag 3 lines first.
  await harness.setup.mockMouse.drag(at.x, at.y, at.x + 3, at.y + 2);
  await harness.waitForText("copied 3 lines");
  await harness.click(at.x, at.y + 6);
  expect(harness.screen()).toContain("copied 3 lines");
});

test("a fast flick — one motion event across many rows — copies every row", async () => {
  const repo = seedContentRepo();
  harness = await launchApp(repo, { width: 170 });
  await openFileView(harness);

  // A real terminal can jump several rows in a single motion event; the
  // renderer's container walk climbs one level per event and under-selects
  // without the selectionClimb patch (PTY-caught: 3 sparse events selected
  // only the anchor row).
  const at = harness.locateText("line 01");
  const mouse = harness.setup.mockMouse;
  await mouse.emitMouseEvent("down", at.x, at.y, 0, {});
  await mouse.emitMouseEvent("drag", at.x + 5, at.y + 8, 0, {});
  await mouse.emitMouseEvent("up", at.x + 5, at.y + 8, 0, {});
  await harness.waitForText("copied 9 lines");
});

test("releasing a drag over a sidebar row does not retarget the panel", async () => {
  const repo = seedContentRepo();
  harness = await launchApp(repo, { width: 170 });
  await openFileView(harness);

  // Drag from main-pane content and RELEASE on the explorer's first row
  // (a dir row — a click there would toggle/select it).
  const from = harness.locateText("line 03");
  const row = harness.locateText("▸  src/");
  const before = harness.screen();
  await harness.setup.mockMouse.drag(from.x, from.y, row.x + 2, row.y);
  await harness.waitForText("copied");
  // The explorer selection/expansion is unchanged: src/ still collapsed.
  expect(harness.screen()).toContain("▸  src/");
  expect(harness.screen().includes("▾  src/")).toBe(false);
  expect(before).toContain("▸  src/");
});

test("keyboard selection in the commit textarea survives the climb patch", async () => {
  const repo = seedContentRepo();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");
  repo.write("src/app.ts", "const alpha = 3;\n");
  await harness.waitForText("src/app.ts");
  await harness.press(" "); // stage it
  await harness.waitForText("1 staged");
  await harness.press("c");
  await harness.waitForText("Commit 1 staged file");

  // The climb patch wraps the renderer's updateSelection process-wide;
  // keyboard (shift+arrow) selection in the textarea rides the same method
  // and must keep working — and must never emit a copy notice (only mouse
  // drags finish through finishSelection).
  await harness.type("abc");
  await harness.press("ARROW_LEFT", { shift: true });
  await harness.press("ARROW_LEFT", { shift: true });
  await harness.type("XY");
  const frame = harness.screen();
  expect(frame).toContain("aXY");
  expect(frame).not.toContain("copied");
});

test("releasing a drag over the modal backdrop keeps the modal open", async () => {
  const repo = seedContentRepo();
  harness = await launchApp(repo, { width: 170 });
  await openFileView(harness);

  await harness.press("?");
  await harness.waitForText("keyboard reference");
  // Drag from modal text out past the frame onto the backdrop, release.
  const inside = harness.locateText("keyboard reference");
  await harness.setup.mockMouse.drag(inside.x, inside.y, 2, 2);
  // The modal survived (click-to-dismiss must ignore drag-ends)…
  expect(harness.screen()).toContain("keyboard reference");
  // …and a real click on the backdrop still dismisses.
  await harness.click(2, 2);
  await harness.waitForGone("keyboard reference");
});
