/**
 * Line wrapping: off by default (everything clips exactly as before), toggled
 * in settings, wraps staging-editor code rows and commit bodies.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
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
  // Toggling wrap persists config; XDG keeps it away from the real ~/.config.
  restoreConfigHome = claimTempConfigHome("stage-wrap-");
});

afterEach(async () => {
  await harness?.dispose();
  harness = null;
  restoreConfigHome();
});

const LONG_LINE = `const filler = "${"wrap ".repeat(40)}"; // WRAPTAIL`;

async function launchWithLongLine() {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write(
    "src/app.ts",
    fs.readFileSync(path.join(repo.root, "src/app.ts"), "utf8") + `${LONG_LINE}\n`,
  );
  harness = await launchApp(repo, { width: 110, height: 40 });
  await harness.waitForText("src/app.ts");
  return harness;
}

async function toggleWrap(app: AppHarness) {
  await app.press(",");
  await app.waitForText("Settings");
  await app.press("TAB"); // theme tab → options tab
  await app.waitForText("Wrap lines");
  await app.press("j"); // diff layout → wrap
  await app.press("l");
  await app.press("ESCAPE");
  await app.waitForGone("Settings");
}

test("staging editor wraps by default; the settings toggle restores clipping", async () => {
  const app = await launchWithLongLine();

  await app.press("RETURN"); // staging editor on src/app.ts
  await app.waitForText("Staging: src/app.ts");
  // Wrap is the default: the continuation rows bring the tail into the frame.
  await app.waitForText("WRAPTAIL");
  await app.press("ESCAPE");
  await app.waitForGone("Staging: src/app.ts");

  await toggleWrap(app); // on → off

  await app.press("RETURN");
  await app.waitForText("Staging: src/app.ts");
  // Clipped now: the tail marker is off-screen.
  expect(app.screen()).not.toContain("WRAPTAIL");
  await app.press("ESCAPE");
  await app.waitForGone("Staging: src/app.ts");

  await toggleWrap(app); // back on for the staging assertion below

  await app.press("RETURN");
  await app.waitForText("Staging: src/app.ts");
  await app.waitForText("WRAPTAIL");

  // Staging the wrapped line still produces a correct patch (the editor
  // auto-exits once the unstaged side empties).
  await app.press(">"); // cursor to the last row (the long line)
  await app.press(" ");
  await app.waitForGone("Staging: src/app.ts");
  expect(app.repo.git("diff --cached")).toContain("WRAPTAIL");
});

test("commit body wraps when enabled", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  const body = `${"prose ".repeat(40)}BODYTAIL`;
  repo.git(`commit --allow-empty -m "wrapped body" -m "${body}"`);
  harness = await launchApp(repo, { width: 110, height: 40 });
  await harness.waitForText("wrapped body");

  await harness.press("4"); // commits panel → details in the main pane
  await harness.waitForText("BODYTAIL"); // wrap is the default
});
