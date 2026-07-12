/**
 * Settings modal: `,` opens it on the theme tab (j/k previews live, enter
 * commits), tab switches sections, options cycle with h/l and persist to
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

const savedConfig = () =>
  fs.existsSync(configPath()) ? JSON.parse(fs.readFileSync(configPath(), "utf8")) : {};

test("comma opens the theme tab; tab reaches options; cycling diff layout persists", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press(",");
  const frame = await harness.waitForText("Settings");
  // Opens on the theme tab with the cursor AND checkmark on the active theme.
  expect(frame).toContain("[ theme ]");
  expect(frame).toContain("✓ github-dark-default");

  await harness.press("TAB");
  const options = await harness.waitForText("[ options ]");
  expect(options).toContain("Diff layout");
  expect(options).toContain("auto");
  expect(options).not.toContain("Theme"); // the theme row moved to its own tab

  await harness.press("l"); // first row IS diff layout now: auto → split
  await harness.waitForText("split");

  // Persisted immediately, without clobbering unknown config content.
  expect(savedConfig().diffLayout).toBe("split");

  await harness.press("TAB"); // options → keys
  const keys = await harness.waitForText("[ keys ]");
  expect(keys).toContain("op.continue"); // the full binding table, defaults shown

  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
});

test("theme tab: j previews without persisting, enter commits, esc reverts", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press(",");
  await harness.waitForText("✓ github-dark-default");

  // Preview: the cursor moves to the next id (which previews live), nothing
  // is persisted, and the checkmark stays on the still-committed theme.
  await harness.press("j");
  await harness.waitForText("▌   github-dark-dimmed");
  expect(savedConfig().theme).toBeUndefined();
  expect(harness.screen()).toContain("✓ github-dark-default");

  // Esc closes and drops the preview — still nothing persisted.
  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
  expect(savedConfig().theme).toBeUndefined();

  // Reopen: the cursor is back on the saved theme. Commit the NEXT one.
  await harness.press(",");
  await harness.waitForText("✓ github-dark-default");
  await harness.press("j");
  await harness.press("RETURN");
  const committed = (savedConfig() as { theme?: string }).theme;
  // Commit must actually ADVANCE — persisting the launch default back would
  // mean the preview cursor stopped moving while this test stayed green.
  expect(committed).toBeDefined();
  expect(committed).not.toBe("github-dark-default");
  await harness.waitForText(`✓ ${committed}`);

  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
});

test("theme tab filter narrows the list; enter keeps it, enter again commits", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press(",");
  await harness.waitForText("✓ github-dark-default");

  // ONE type() call: every keystroke lands in the same tick, so the letters
  // behind the "/" must already see filterEditing=true (the modal-ref gate —
  // this is exactly how a real PTY delivers fast typing or a paste).
  await harness.type("/catppuccin-lat"); // unique prefix of catppuccin-latte
  const narrowed = await harness.waitForText("/catppuccin-lat");
  expect(narrowed).toContain("catppuccin-latte");
  expect(narrowed).toContain("1/1"); // one match — position proves narrowing
  expect(narrowed).not.toContain("github-dark-default");

  await harness.press("RETURN"); // keep the filter, back to list nav
  await harness.press("RETURN"); // commit the single match
  await harness.waitForText("✓ catppuccin-latte");
  expect(savedConfig().theme).toBe("catppuccin-latte");

  // Esc clears the kept filter first; only the next esc closes.
  await harness.press("ESCAPE");
  await harness.waitForGone("/catppuccin-lat");
  expect(harness.screen()).toContain("Settings");
  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
});

test("short terminal: theme list windows around the cursor, footer stays visible", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  // 22 rows: the list height is bound by the terminal, not the 14-row cap —
  // one row too many and yoga clips the FOOTER (the off-by-one this guards).
  harness = await launchApp(repo, { width: 170, height: 22 });
  await harness.waitForText("[2] Files");

  await harness.press(",");
  const frame = await harness.waitForText("Settings");
  expect(frame).toContain("/ filter"); // footer hint row survived the clamp

  await harness.press("G"); // list.last — jumps AND scrolls the window
  const bottom = await harness.waitForText("▌   vitesse-light");
  expect(bottom).toContain("65/65");
  expect(bottom).toContain("/ filter");

  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
});

test("ctrl+c closes the modal even while editing the theme filter", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press(",");
  await harness.waitForText("Settings");
  await harness.type("/cat");
  await harness.waitForText("/cat");
  await harness.press("c", { ctrl: true }); // escape hatch, not filter text
  await harness.waitForGone("Settings");
  expect(harness.quitCalled()).toBe(false); // closed the modal, not the app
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
  await harness.waitForText("Settings");
  await harness.press("TAB");
  await harness.waitForText("Sidebar width");
  expect(harness.screen()).toContain("30%");
  await harness.press("j");
  await harness.press("j"); // diff layout → wrap → sidebar width
  await harness.press("l"); // 30% → 35%
  await harness.waitForText("35%");
  expect(savedConfig().sidebarWidth).toBe(0.35);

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
  await harness.waitForText("Settings");
  await harness.press("TAB");
  await harness.waitForText("Diff context");
  for (let i = 0; i < 3; i += 1) {
    await harness.press("j"); // layout → wrap → sidebar → diff context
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
  expect(savedConfig().diffContext).toBe(0);
});

test("confirm-on-quit gates q behind a confirm modal", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press(",");
  await harness.waitForText("Settings");
  await harness.press("TAB");
  await harness.waitForText("Confirm quit");
  for (let i = 0; i < 5; i += 1) {
    await harness.press("j"); // down to the Confirm quit row
  }
  await harness.press("l"); // off → on
  await harness.waitForText("on");
  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
  expect(savedConfig().confirmOnQuit).toBe(true);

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
  await harness.waitForText("Settings");
  await harness.press("TAB");
  await harness.waitForText("Scroll speed");
  for (let i = 0; i < 4; i += 1) {
    await harness.press("j"); // down to the Scroll speed row
  }
  for (let i = 0; i < 6; i += 1) {
    await harness.press("l"); // 2 → 8 rows
  }
  await harness.waitForText("8 rows");
  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
  expect(savedConfig().scrollSpeed).toBe(8);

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
  await harness.waitForText("Settings");
  await harness.press("TAB");
  await harness.waitForText("Transparency");
  for (let i = 0; i < 6; i += 1) {
    await harness.press("j"); // down to the Transparency row
  }
  await harness.press("l"); // off → on
  await harness.waitForText("on");
  expect(savedConfig().transparentBackground).toBe(true);
  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
  // The app still renders (chrome now paints nothing behind panels); content
  // colors are invisible to char frames, so persistence + liveness is the
  // assertable surface here.
  await harness.waitForText("[2] Files");
});
