/**
 * Settings modal: `,` opens it, h/l cycles values live, changes persist to
 * config.json (XDG_CONFIG_HOME keeps these tests out of the real ~/.config).
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { configPath } from "../src/core/config";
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
  restoreConfigHome = claimTempConfigHome("chunk-settings-");
});

afterEach(() => {
  harness?.dispose();
  harness = null;
  restoreConfigHome();
});

test("comma opens settings; cycling diff layout applies and persists", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press(",");
  const frame = await harness.waitForText("Settings");
  expect(frame).toContain("Theme");
  expect(frame).toContain("Diff layout");
  expect(frame).toContain("auto");
  expect(frame).toContain("defaults (edit in config.json)");

  await harness.press("j"); // move to the Diff layout row
  await harness.press("l"); // auto → split
  await harness.waitForText("split");

  // Persisted immediately, without clobbering unknown config content.
  const raw = JSON.parse(fs.readFileSync(configPath(), "utf8"));
  expect(raw.diffLayout).toBe("split");

  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
});

test("sidebar width cycles live and persists as a fraction", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");
  // Commit details render only in the main pane, so "Author:" anchors the
  // pane's left edge; its column proves the layout actually moved.
  await harness.press("4");
  await harness.waitForText("Author:");
  const anchorColumn = () => {
    const line = harness!
      .screen()
      .split("\n")
      .find((row) => row.includes("Author:"));
    return line ? line.indexOf("Author:") : -1;
  };
  const before = anchorColumn();
  expect(before).toBeGreaterThan(0);

  await harness.press(",");
  await harness.waitForText("Sidebar width");
  expect(harness.screen()).toContain("30%");
  await harness.press("j");
  await harness.press("j");
  await harness.press("j"); // theme → diff layout → wrap → sidebar width
  await harness.press("l"); // 30% → 35%
  await harness.waitForText("35%");
  const raw = JSON.parse(fs.readFileSync(configPath(), "utf8"));
  expect(raw.sidebarWidth).toBe(0.35);

  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
  // 35% of 170 vs 30% of 170: the sidebar gained ~8 columns live.
  expect(anchorColumn()).toBeGreaterThan(before);
});

test("diff context applies live: 0 lines hides the context rows", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  // Change one middle line; with default -U3 the diff shows "bravo" as
  // context above it, with 0 lines of context it must disappear. ("charlie"
  // would be a bad probe: git quotes it in the @@ hunk heading even at -U0.)
  repo.write(
    "src/app.ts",
    fs
      .readFileSync(path.join(repo.root, "src", "app.ts"), "utf8")
      .replace("const delta = 1;", "const delta = 2;"),
  );
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("src/app.ts");
  await harness.waitForText("bravo"); // default context visible in the diff

  await harness.press(",");
  await harness.waitForText("Diff context");
  for (let i = 0; i < 4; i += 1) {
    await harness.press("j"); // theme → layout → wrap → sidebar → diff context
  }
  await harness.press("h");
  await harness.press("h");
  await harness.press("h"); // 3 → 2 → 1 → 0 lines
  await harness.waitForText("0 lines");
  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");

  // The content effect refetches with -U0: changed line stays, context goes.
  await harness.waitForGone("bravo");
  expect(harness.screen()).toContain("delta");
  expect(JSON.parse(fs.readFileSync(configPath(), "utf8")).diffContext).toBe(0);
});

test("confirm-on-quit gates q behind a confirm modal", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press(",");
  await harness.waitForText("Confirm quit");
  for (let i = 0; i < 6; i += 1) {
    await harness.press("j"); // down to the Confirm quit row
  }
  await harness.press("l"); // off → on
  await harness.waitForText("on");
  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
  expect(JSON.parse(fs.readFileSync(configPath(), "utf8")).confirmOnQuit).toBe(true);

  await harness.press("q");
  await harness.waitForText("Quit chunk?");
  await harness.press("ESCAPE"); // n/esc stays
  await harness.waitForGone("Quit chunk?");
  expect(harness.quitCalled()).toBe(false);

  await harness.press("q");
  await harness.waitForText("Quit chunk?");
  await harness.press("y");
  expect(harness.quitCalled()).toBe(true);
});

test("scroll speed changes how far j scrolls the diff pane", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  // A tall untracked file so the diff overflows the viewport.
  repo.write(
    "big.txt",
    Array.from({ length: 60 }, (_, i) => `line${String(i + 1).padStart(3, "0")}`).join("\n") + "\n",
  );
  harness = await launchApp(repo, { width: 110, height: 30 }); // stack layout
  await harness.waitForText("big.txt");

  await harness.press(",");
  await harness.waitForText("Scroll speed");
  for (let i = 0; i < 5; i += 1) {
    await harness.press("j"); // down to the Scroll speed row
  }
  for (let i = 0; i < 6; i += 1) {
    await harness.press("l"); // 2 → 8 rows
  }
  await harness.waitForText("8 rows");
  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
  expect(JSON.parse(fs.readFileSync(configPath(), "utf8")).scrollSpeed).toBe(8);

  // "l", not enter: in the files panel enter is files.editHunks (a no-op on
  // an untracked file), while l is list.open's unshadowed alias.
  await harness.press("l");
  await harness.waitForText("line001");
  await harness.press("j"); // ONE press must scroll 8 rows, not the default 2
  await harness.waitForGone("line003"); // still visible under a 2-row scroll
  expect(harness.screen()).toContain("line009");
});

test("transparency toggles and persists", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press(",");
  await harness.waitForText("Transparency");
  for (let i = 0; i < 7; i += 1) {
    await harness.press("j"); // down to the Transparency row
  }
  await harness.press("l"); // off → on
  await harness.waitForText("on");
  expect(JSON.parse(fs.readFileSync(configPath(), "utf8")).transparentBackground).toBe(true);
  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
  // The app still renders (chrome now paints nothing behind panels); content
  // colors are invisible to char frames, so persistence + liveness is the
  // assertable surface here.
  await harness.waitForText("[2] Files");
});

test("theme cycling applies live and persists the id", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press(",");
  await harness.waitForText("Settings");
  await harness.press("l"); // cycle theme forward on the first row
  await harness.waitForGone("‹ github-dark-default ›"); // the row left the default
  const saved = (JSON.parse(fs.readFileSync(configPath(), "utf8")) as { theme: string }).theme;
  // Cycling must actually ADVANCE — persisting the launch default back would
  // mean "l" stopped cycling while this test stayed green.
  expect(saved).not.toBe("github-dark-default");
  expect(saved.length).toBeGreaterThan(0);
  expect(harness.screen()).toContain(saved);

  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
});
