/**
 * Settings modal: `;` opens it on the theme tab (j/k previews live, enter
 * commits), tab switches sections, options cycle with h/l and persist to
 * config.json (XDG_CONFIG_HOME keeps these tests out of the real ~/.config).
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { act } from "react";
import { configPath, flushConfigWrites } from "../src/core/config";
import { VERSION } from "../src/version";
import {
  claimTempConfigHome,
  createFixtureRepo,
  gotoOption,
  launchApp,
  seedBasicRepo,
  type AppHarness,
} from "./harness";

let harness: AppHarness | null = null;
let restoreConfigHome: () => void;

// The about tab now reads `git config --global` for the identity (global) row.
// Pin it to a throwaway file for EVERY test in this file so a rendered about
// tab can never surface — or a test's write can never touch — the developer's
// real ~/.gitconfig. runGit spreads process.env, so this env pin reaches it.
let globalConfigDir: string;
let globalConfigFile: string;
let savedGlobalConfig: string | undefined;

// The about tab's github-token probe honors these; snapshot to restore, since
// the harness shares one process (env leaks poison later tests).
const GH_ENV_KEYS = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "GH_CONFIG_DIR",
  "GH_PATH",
];
const savedGhEnv: Record<string, string | undefined> = {};
for (const key of GH_ENV_KEYS) {
  savedGhEnv[key] = process.env[key];
}

/** Make the about tab's token probe fully hermetic: no env token, an EMPTY gh
 *  config dir (so hosts.yml can never be read from the developer's real
 *  ~/.config/gh), and GH_PATH pointed at a nonexistent exe (so the last-resort
 *  `gh auth token` spawn ENOENT-fails instead of hitting a real gh). Resolves
 *  to "not found" unless a caller then sets a token env var. */
function isolateGh(): void {
  for (const key of [
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_ENTERPRISE_TOKEN",
    "GITHUB_ENTERPRISE_TOKEN",
  ]) {
    delete process.env[key];
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stage-gh-"));
  process.env["GH_CONFIG_DIR"] = dir;
  process.env["GH_PATH"] = path.join(dir, "no-such-gh");
}

beforeEach(() => {
  restoreConfigHome = claimTempConfigHome("stage-settings-");
  globalConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "stage-gitconfig-"));
  globalConfigFile = path.join(globalConfigDir, "gitconfig");
  savedGlobalConfig = process.env["GIT_CONFIG_GLOBAL"];
  process.env["GIT_CONFIG_GLOBAL"] = globalConfigFile;
});

afterEach(async () => {
  await harness?.dispose();
  harness = null;
  restoreConfigHome();
  if (savedGlobalConfig === undefined) {
    delete process.env["GIT_CONFIG_GLOBAL"];
  } else {
    process.env["GIT_CONFIG_GLOBAL"] = savedGlobalConfig;
  }
  fs.rmSync(globalConfigDir, { recursive: true, force: true });
  delete process.env["STAGE_NO_FFF"];
  for (const key of GH_ENV_KEYS) {
    if (savedGhEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = savedGhEnv[key];
    }
  }
});

/** Open settings and step theme → options → keys → about. */
async function openAboutTab(h: AppHarness): Promise<void> {
  await h.press(";");
  await h.waitForText("▌ Theme");
  await h.press("TAB");
  await h.waitForText("▌ Options");
  await h.press("TAB");
  await h.waitForText("▌ Keys");
  await h.press("TAB");
  await h.waitForText("▌ About");
}

// saveConfig() is fire-and-forget behind a module-global chain, so a settings
// keypress paints its notice from React state BEFORE the write lands. Reading
// the file straight after a waitForText therefore races the write — and
// waitForText grants no time of its own when the text is already in the frame.
// Draining the queue first makes the read deterministic instead of load-
// dependent (this raced 3× under parallel shards, 2026-07-18/19).
const savedConfig = async () => {
  await flushConfigWrites();
  return fs.existsSync(configPath()) ? JSON.parse(fs.readFileSync(configPath(), "utf8")) : {};
};

test("; opens the theme tab; tab reaches options; cycling diff layout persists", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press(";");
  const frame = await harness.waitForText("Settings");
  // Opens on the theme tab with the cursor AND checkmark on the active theme.
  expect(frame).toContain("▌ Theme");
  expect(frame).toContain("✓ github-dark-default");

  await harness.press("TAB");
  const options = await harness.waitForText("▌ Options");
  expect(options).toContain("Diff layout");
  expect(options).toContain("auto");
  // The theme row moved to its own section — the nav lists "Theme" from every
  // section now, so the tell is that no theme VALUE is cyclable here.
  expect(options).not.toContain("github-dark-default");

  await harness.press("l"); // first row IS diff layout now: auto → split
  await harness.waitForText("split");

  // Persisted immediately, without clobbering unknown config content.
  expect((await savedConfig()).gui?.diffLayout).toBe("split");

  await harness.press("TAB"); // options → keys
  const keys = await harness.waitForText("▌ Keys");
  expect(keys).toContain("op.menu"); // the full binding table, defaults shown

  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
});

test("theme tab: j previews without persisting, enter commits, esc reverts", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press(";");
  await harness.waitForText("✓ github-dark-default");

  // Preview: the cursor moves to the next id (which previews live), nothing
  // is persisted, and the checkmark stays on the still-committed theme.
  await harness.press("j");
  await harness.waitForText("▌   github-dark-dimmed");
  expect((await savedConfig()).gui?.theme).toBeUndefined();
  expect(harness.screen()).toContain("✓ github-dark-default");

  // Esc closes and drops the preview — still nothing persisted.
  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
  expect((await savedConfig()).gui?.theme).toBeUndefined();

  // Reopen: the cursor is back on the saved theme. Commit the NEXT one.
  await harness.press(";");
  await harness.waitForText("✓ github-dark-default");
  await harness.press("j");
  await harness.press("RETURN");
  const committed = ((await savedConfig()) as { gui?: { theme?: string } }).gui?.theme;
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

  await harness.press(";");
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
  expect((await savedConfig()).gui?.theme).toBe("catppuccin-latte");

  // Esc clears the kept filter first; only the next esc closes.
  await harness.press("ESCAPE");
  await harness.waitForGone("/catppuccin-lat");
  expect(harness.screen()).toContain("Settings");
  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
});

test("a 3-theme crawl reclaims highlighter memory but keeps the diff painting", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  // A modified file so the main pane shows a real diff to keep on screen.
  repo.write(
    "src/app.ts",
    fs
      .readFileSync(path.join(repo.root, "src", "app.ts"), "utf8")
      .replace("const delta = 1;", "const delta = 2;"),
  );
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("src/app.ts");
  await harness.waitForText("bravo"); // diff content is on screen

  await harness.press(";");
  await harness.waitForText("✓ github-dark-default");
  // Crawl 3+ distinct previews (open notes the committed theme; each j notes
  // one more), tripping the >2-distinct reclaim on close.
  await harness.press("j");
  await harness.press("j");
  await harness.press("j");
  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");

  // After the reclaim (dispose + flush + prewarm) the main pane still renders
  // its diff content and the app did not crash. NOTE: char frames cannot see
  // color, so this asserts CONTENT presence + liveness only — the no-flash-to-
  // plain-text guarantee rests on the traced stale-while-revalidate argument
  // (useHighlightedDiff keeps its committed spans in React state across the
  // flush) plus manual/PTY verification, not on this frame.
  await harness.waitForText("bravo");
  expect(harness.screen()).toContain("delta");
  expect(harness.quitCalled()).toBe(false);
});

test("short terminal: theme list windows around the cursor, footer stays visible", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  // 22 rows: the list height is bound by the terminal, not the 14-row cap —
  // one row too many and yoga clips the FOOTER (the off-by-one this guards).
  harness = await launchApp(repo, { width: 170, height: 22 });
  await harness.waitForText("[2] Files");

  await harness.press(";");
  const frame = await harness.waitForText("Settings");
  expect(frame).toContain("esc close"); // footer hint row survived the clamp

  await harness.press(">"); // list.last — jumps AND scrolls the window
  const bottom = await harness.waitForText("▌   vitesse-light");
  expect(bottom).toContain("66/66"); // 65 themes + the auto pseudo-entry
  expect(bottom).toContain("esc close");

  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
});

test("ctrl+c closes the modal even while editing the theme filter", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press(";");
  await harness.waitForText("Settings");
  await harness.type("/cat");
  await harness.waitForText("/cat");
  await harness.press("c", { ctrl: true }); // escape hatch, not filter text
  await harness.waitForGone("Settings");
  expect(harness.quitCalled()).toBe(false); // closed the modal, not the app
});

test("sidebar side cycles live and persists", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");
  expect(harness.locateText("[2] Files").x).toBeLessThan(85);

  await harness.press(";");
  await harness.waitForText("Settings");
  await harness.press("TAB");
  await gotoOption(harness, "Sidebar side");
  await harness.press("l"); // left → right
  await harness.waitForText("‹ right ›");
  expect((await savedConfig()).gui?.sidebarSide).toBe("right");

  // h is the other direction on every option row, this one included.
  await harness.press("h");
  await harness.waitForText("‹ left ›");
  expect((await savedConfig()).gui?.sidebarSide).toBe("left");
  await harness.press("l");
  await harness.waitForText("‹ right ›");

  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
  // The panels crossed the terminal without a restart.
  await harness.waitUntil(
    () => harness!.locateText("[2] Files").x > 85,
    "sidebar moved to the right",
  );
  // sidebarOf follows the side the FRAME shows: pinned to the launch side it
  // would slice the main pane's columns and pass any assertion vacuously.
  expect(harness.sidebar()).toContain("[2] Files");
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

  await harness.press(";");
  await harness.waitForText("Settings");
  await harness.press("TAB");
  await harness.waitForText("Sidebar width");
  expect(harness.screen()).toContain("30%");
  await gotoOption(harness, "Sidebar width");
  await harness.press("l"); // 30% → 35%
  await harness.waitForText("35%");
  expect((await savedConfig()).gui?.sidePanelWidth).toBe(0.35);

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

  await harness.press(";");
  await harness.waitForText("Settings");
  await harness.press("TAB");
  await gotoOption(harness, "Diff context");
  await harness.press("h");
  await harness.press("h");
  await harness.press("h"); // 3 → 2 → 1 → 0 lines
  await harness.waitForText("0 lines");
  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");

  // The content effect refetches with -U0: changed line stays, context goes.
  await harness.waitForGone("bravo");
  expect(harness.screen()).toContain("delta");
  expect((await savedConfig()).git?.diffContextSize).toBe(0);
});

test("rename similarity row cycles by 5 and persists", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press(";");
  await harness.waitForText("Settings");
  await harness.press("TAB");
  await gotoOption(harness, "Rename similarity");
  await harness.press("l"); // 50% → 55%
  await harness.waitForText("55%");
  await harness.press("l"); // 55% → 60%
  await harness.waitForText("60%");
  await harness.press("h"); // 60% → 55%
  await harness.waitForText("55%");
  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
  expect((await savedConfig()).git?.renameSimilarityThreshold).toBe(55);
});

test("confirm-on-quit gates q behind a confirm modal", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press(";");
  await harness.waitForText("Settings");
  await harness.press("TAB");
  await gotoOption(harness, "Confirm on quit");
  await harness.press("l"); // off → on
  await harness.waitForText("on");
  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
  expect((await savedConfig()).confirmOnQuit).toBe(true);

  await harness.press("q");
  await harness.waitForText("Quit stage?");
  await harness.press("ESCAPE"); // n/esc stays
  await harness.waitForGone("Quit stage?");
  expect(harness.quitCalled()).toBe(false);

  await harness.press("q");
  await harness.waitForText("Quit stage?");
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

  await harness.press(";");
  await harness.waitForText("Settings");
  await harness.press("TAB");
  await gotoOption(harness, "Scroll speed");
  for (let i = 0; i < 6; i += 1) {
    await harness.press("l"); // 2 → 8 rows
  }
  await harness.waitForText("8 rows");
  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
  expect((await savedConfig()).gui?.scrollHeight).toBe(8);

  // "0", not enter: in the files panel enter is files.editHunks (a no-op on
  // an untracked file), while 0 is list.open's unshadowed key (lazygit's
  // focusMainView — l/→ move between panels now).
  await harness.press("0");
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

  await harness.press(";");
  await harness.waitForText("Settings");
  await harness.press("TAB");
  await gotoOption(harness, "Transparency");
  await harness.press("l"); // off → on
  await harness.waitForText("on");
  expect((await savedConfig()).gui?.transparentBackground).toBe(true);
  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
  // The app still renders (chrome now paints nothing behind panels); content
  // colors are invisible to char frames, so persistence + liveness is the
  // assertable surface here.
  await harness.waitForText("[2] Files");
});

test("command log: the settings row persists, the @ menu toggle does not", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  // Session-only path first: @ → show writes NOTHING to config.json.
  await harness.type("@");
  await harness.waitForText("show command log");
  await harness.press("RETURN");
  await harness.waitForText("commands stage runs appear here");
  expect((await savedConfig()).gui?.showCommandLog).toBeUndefined();

  // The settings row is the persistent path: toggling it saves the default.
  await harness.press(";");
  await harness.waitForText("Settings");
  await harness.press("TAB");
  await gotoOption(harness, "Command log");
  await harness.press("l"); // the session toggle above turned it on → off
  await harness.waitForText("off");
  expect((await savedConfig()).gui?.showCommandLog).toBe(false);

  // The row drives the LIVE strip too: hidden as soon as the modal closes.
  await harness.press("ESCAPE");
  await harness.waitForGone("commands stage runs appear here");
});

test("commit graph: the settings row toggles the lanes live and persists", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  // A second commit so the panel has a lane to draw at all.
  repo.git("commit -q --allow-empty -m second");
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("second");
  expect(harness.screen()).toContain("○"); // default on

  await harness.press(";");
  await harness.waitForText("Settings");
  await harness.press("TAB");
  await gotoOption(harness, "Commit graph");
  await harness.press("l"); // on → off, applies live and persists
  await harness.waitForText("Commit graph");
  expect((await savedConfig()).git?.log?.showGraph).toBe(false);

  await harness.press("ESCAPE");
  await harness.waitForGone("○");
});

test("pull mode cycles and persists", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press(";");
  await harness.waitForText("Settings");
  await harness.press("TAB");
  await gotoOption(harness, "Pull mode");
  await harness.press("l"); // auto → merge
  await harness.waitForText("merge");
  expect((await savedConfig()).git?.pull?.mode).toBe("merge");

  await harness.press("l"); // merge → rebase
  await harness.waitForText("rebase");
  expect((await savedConfig()).git?.pull?.mode).toBe("rebase");

  await harness.press("h"); // back: rebase → merge
  expect((await savedConfig()).git?.pull?.mode).toBe("merge");
});

test("options tab: / narrows the list, and h/l cycles the row the FILTER put under the cursor", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press(";");
  await harness.waitForText("Settings");
  await harness.press("TAB");
  const options = await harness.waitForText("▌ Options");
  // The bar states itself before anything is typed — an empty one used to
  // render blank, leaving `/` discoverable only through the footer hint that
  // the two-pane layout drops.
  expect(options).toContain("filter options");

  // ONE type() call: every keystroke lands in the same tick, so the letters
  // behind the "/" must already see filterEditing=true (the modal-ref gate).
  // The `l` and `u` in "pull" prove the isolation too — unfiltered they would
  // cycle a value and reach nothing respectively.
  await harness.type("/pull");
  const narrowed = await harness.waitForText("/pull");
  expect(narrowed).toContain("Pull mode");
  expect(narrowed).toContain("1/1"); // one match — position proves narrowing
  expect(narrowed).not.toContain("Diff layout");

  await harness.press("RETURN"); // keep the filter, back to row nav
  // The cursor sits at index 0 of the NARROWED list; index 0 of the FULL list
  // is "Diff layout". Cycling by position rather than by row id would move
  // that setting instead, which is why cycle() takes an id.
  await harness.press("l"); // pull mode: auto → merge
  await harness.waitForText("merge");
  const saved = await savedConfig();
  expect(saved.git?.pull?.mode).toBe("merge");
  expect(saved.gui?.diffLayout).toBeUndefined();

  // Esc clears the kept filter first; only the next esc closes. The whole
  // list is back (the count, not a row — the list windows around the cursor,
  // which the restore left down on "Pull mode").
  await harness.press("ESCAPE");
  const cleared = await harness.waitForGone("/pull");
  expect(cleared).toContain("/filter options");
  expect(cleared).toContain("16/21");
  expect(cleared).toContain("▌ Pull mode");
  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
});

test("code nav: the settings row toggles off, persists, and disables g", async () => {
  const repo = createFixtureRepo();
  repo.write("main.ts", "const value = 1;\n");
  repo.git("add -A");
  repo.git('commit -qm "seed"');
  // A worktree change so main.ts is an eligible file view; a root file so it is
  // the explorer's default selection.
  repo.write("main.ts", "const value = 1;\nconst two = 2;\n");
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press(";");
  await harness.waitForText("Settings");
  await harness.press("TAB");
  await harness.waitForText("▌ Options");
  await gotoOption(harness, "Code navigation");
  await harness.press(" "); // space cycles the toggle: on → off
  await harness.waitForText("off");
  expect((await savedConfig()).codeNav).toBe(false);

  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");

  // The session value is live: g in a file view short-circuits before any spawn.
  await harness.press("E"); // explorer
  await harness.waitForText("main.ts (file)");
  await harness.press("RETURN"); // focus the main pane
  await harness.press("w"); // activate the identifier cursor
  await harness.press("g");
  await harness.waitForText("code navigation disabled (settings)");
});

// ── theme "auto" (follows the terminal's light/dark mode) ────────────────────

/** Mean painted-background brightness (0..1) across the whole frame: every
 *  dark-theme surface is dark and every light-theme surface is light, so the
 *  mean separates the modes without depending on any one span's position. */
function averageBgBrightness(h: AppHarness) {
  const frame = h.setup.captureSpans();
  let total = 0;
  let count = 0;
  for (const line of frame.lines) {
    for (const span of line.spans) {
      const [r, g, b] = span.bg.toInts();
      total += (r * 299 + g * 587 + b * 114) / 1000 / 255;
      count += 1;
    }
  }
  return count === 0 ? 0 : total / count;
}

/** Emit the renderer's own theme_mode event (what a real OSC 11 answer or a
 *  terminal color-scheme change notification produces) and repaint. */
async function announceThemeMode(h: AppHarness, mode: "light" | "dark") {
  await act(async () => {
    h.setup.renderer.emit("theme_mode", mode);
  });
  // Repaint in a SECOND act window: the state update commits when the first
  // one exits, so a renderOnce alongside the emit would paint the old tree.
  await act(async () => {
    await h.setup.renderOnce();
    await Bun.sleep(0);
    await h.setup.renderOnce();
  });
}

test("theme auto: quiet dark fallback, then live re-resolve when the terminal answers", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  harness = await launchApp(repo, { width: 120, themeSelection: "auto" });
  await harness.waitForText("[2] Files");

  // The test terminal never answers OSC 11: auto starts as the dark default.
  expect(averageBgBrightness(harness)).toBeLessThan(0.35);

  // The checkmark and cursor sit on the committed SELECTION, not its resolution.
  await harness.press(";");
  const frame = await harness.waitForText("auto (follow terminal light/dark)");
  expect(frame).toContain("✓ auto");
  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");

  // The terminal answers light: the whole UI re-resolves live…
  await announceThemeMode(harness, "light");
  expect(averageBgBrightness(harness)).toBeGreaterThan(0.6);

  // …and keeps tracking (a later switch back is not a one-shot).
  await announceThemeMode(harness, "dark");
  expect(averageBgBrightness(harness)).toBeLessThan(0.35);
});

test("a mode answer does NOT move a committed concrete theme", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  harness = await launchApp(repo, { width: 120 });
  await harness.waitForText("[2] Files");

  await announceThemeMode(harness, "light");
  expect(averageBgBrightness(harness)).toBeLessThan(0.35); // still github-dark-default
});

test("a mode flip WHILE previewing the auto row repaints the preview live", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  harness = await launchApp(repo, { width: 120 }); // committed theme stays CONCRETE
  await harness.waitForText("[2] Files");

  await harness.press(";");
  await harness.waitForText("✓ github-dark-default");
  await harness.type("/auto");
  await harness.waitForText("auto (follow terminal light/dark)");
  await harness.press("RETURN"); // keep the filter — cursor previews the auto row
  expect(averageBgBrightness(harness)).toBeLessThan(0.35); // auto resolves dark (no answer)

  // The terminal flips to light mid-preview: the committed selection is
  // concrete (no theme.set fires), so only the render-reactive mode state
  // keeps the painted preview truthful.
  await announceThemeMode(harness, "light");
  expect(averageBgBrightness(harness)).toBeGreaterThan(0.6);
  expect((await savedConfig()).gui?.theme).toBeUndefined(); // still just a preview

  await harness.press("ESCAPE"); // clear the kept filter
  await harness.waitForGone("/auto");
  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
  // The preview dies with the modal; the committed concrete theme returns.
  expect(averageBgBrightness(harness)).toBeLessThan(0.35);
});

test("L/D set the auto targets from any theme row: persist, mark, and notice", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  harness = await launchApp(repo, { width: 170 }); // committed theme CONCRETE
  await harness.waitForText("[2] Files");

  await harness.press(";");
  await harness.waitForText("✓ github-dark-default");
  await harness.type("/catppuccin-lat"); // narrow to catppuccin-latte
  await harness.waitForText("1/1");
  await harness.press("RETURN"); // keep the filter, back to list nav
  await harness.press("L", { shift: true });
  // Persisted, marked, and the notice explains the scope (nothing repainted —
  // the committed selection is concrete).
  const noticed = await harness.waitForText("themeLight = catppuccin-latte", 150);
  expect(noticed).toContain("(used when theme is auto)");
  expect((await savedConfig()).gui?.themeLight).toBe("catppuccin-latte");
  expect(harness.screen()).toContain("catppuccin-latte ☀");

  // The same row can carry both markers.
  await harness.press("D", { shift: true });
  await harness.waitForText("catppuccin-latte ☀ ☾", 150);
  expect((await savedConfig()).gui?.themeDark).toBe("catppuccin-latte");

  await harness.press("ESCAPE"); // clear the kept filter
  await harness.waitForGone("/catppuccin-lat");
  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
  // The committed CONCRETE theme never moved (the light frame while the
  // modal was open was the cursor previewing latte, not the targets).
  expect(averageBgBrightness(harness)).toBeLessThan(0.35);
  expect((await savedConfig()).gui?.theme).toBeUndefined();
});

test("L on the auto row is refused; under a committed auto, D applies live", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  harness = await launchApp(repo, { width: 170, themeSelection: "auto" });
  await harness.waitForText("[2] Files");

  await harness.press(";");
  await harness.waitForText("✓ auto"); // cursor opens on the committed auto row
  await harness.press("L", { shift: true });
  await harness.waitForText("✗ pick a concrete theme as the auto target", 150);
  expect((await savedConfig()).gui?.themeLight).toBeUndefined();

  // Cursor to a light theme id and set it as the DARK target: the committed
  // selection is auto (mode unanswered → dark), so it applies live.
  await harness.type("/catppuccin-lat");
  await harness.waitForText("1/1");
  await harness.press("RETURN"); // keep the filter
  await harness.press("D", { shift: true });
  const noticed = await harness.waitForText("themeDark = catppuccin-latte", 150);
  expect(noticed).not.toContain("(used when"); // auto + matching mode — applied now
  expect((await savedConfig()).gui?.themeDark).toBe("catppuccin-latte");
  expect(averageBgBrightness(harness)).toBeGreaterThan(0.6); // latte is light

  // The OPPOSITE-mode target under a committed auto repaints nothing (the
  // terminal is dark-resolved) — the notice must say when it will matter.
  await harness.press("L", { shift: true });
  await harness.waitForText("themeLight = catppuccin-latte (used when the terminal is light)", 150);
  expect((await savedConfig()).gui?.themeLight).toBe("catppuccin-latte");
});

test("a typo'd startup theme normalizes the selection to its fallback", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  harness = await launchApp(repo, { width: 170, themeSelection: "github-drak-default" });
  await harness.waitForText("[2] Files");

  // The checkmark and cursor sit on the RESOLVED fallback — not on row 0
  // with no checkmark anywhere (the raw typo string matches no row).
  await harness.press(";");
  const frame = await harness.waitForText("Settings");
  expect(frame).toContain("▌ ✓ github-dark-default");
});

test('committing auto persists theme "auto" and reopening lands on it', async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press(";");
  await harness.waitForText("✓ github-dark-default");
  // Filter by a LABEL word: the row says "follow terminal light/dark", so "terminal"
  // must find it (matching the bare id "auto" alone would read broken).
  await harness.type("/terminal");
  const narrowed = await harness.waitForText("auto (follow terminal light/dark)");
  expect(narrowed).toContain("1/1"); // no theme id contains "terminal"
  await harness.press("RETURN"); // keep the filter
  await harness.press("RETURN"); // commit the single match
  await harness.waitForText("✓ auto");
  expect((await savedConfig()).gui?.theme).toBe("auto");

  await harness.press("ESCAPE"); // clear the kept filter
  await harness.waitForGone("/terminal"); // settle: back-to-back escapes merge in the parser
  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");

  // Reopen: the cursor sits on the auto row (the committed selection).
  await harness.press(";");
  const reopened = await harness.waitForText("Settings");
  expect(reopened).toContain("▌ ✓ auto");
});

// ── the "about" tab (read-only diagnostics) ──────────────────────────────────

test("the nav pane's digits jump straight to a section", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press(";");
  await harness.waitForText("▌ Theme");

  // The nav prints these shortcuts beside each row, so they have to work —
  // they are the only advertisement, the footer's "tab section" hint having
  // been dropped from the two-pane layout.
  await harness.press("3");
  const keys = await harness.waitForText("▌ Keys");
  expect(keys).toContain("op.menu");

  await harness.press("1");
  await harness.waitForText("▌ Theme");
  await harness.press("2");
  const options = await harness.waitForText("▌ Options");
  expect(options).toContain("Diff layout");

  // A digit past the last section is inert, not a crash or a blank pane.
  await harness.press("9");
  expect(harness.screen()).toContain("▌ Options");

  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
});

test("a narrow terminal drops the nav pane for the tab bar", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  // Under TWO_PANE_MIN the nav column would leave a content pane too narrow to
  // read, so the single-pane layout takes over — every section still reachable.
  // 72 is inside the 70..76 band that branch serves (the app refuses under 70).
  harness = await launchApp(repo, { width: 72 });
  await harness.waitForText("[2] Files");

  await harness.press(";");
  const frame = await harness.waitForText("Settings");
  expect(frame).toContain("[ theme ]"); // the tab bar, not the nav column
  expect(frame).not.toContain("▌ Theme");

  await harness.press("TAB");
  const options = await harness.waitForText("[ options ]");
  expect(options).toContain("Diff layout");

  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
});

test("keys tab: groups and labels render, and re-filtering leaves no stale header", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press(";");
  await harness.waitForText("▌ Theme");
  await harness.press("TAB");
  await harness.waitForText("▌ Options");
  await harness.press("TAB");
  await harness.waitForText("▌ Keys");

  // Rows carry the binding's LABEL, not just its id — `plan.moveDown` alone
  // never said what it does. The filter reaches the label too: op.menu has no
  // "rebase" anywhere in its id.
  await harness.type("/stash");
  await harness.waitForText("files.stash");
  expect(harness.screen()).toContain("files"); // the group header for those rows

  // Re-filtering must REPLACE the group headers, not accumulate them. Mixing
  // element types in the body's keyed list used to strand the previous
  // filter's first header on screen and push every real row down a row.
  await harness.press("RETURN"); // keep the filter, back to list nav
  await harness.press("ESCAPE"); // clear it
  await harness.waitForGone("/stash");
  await harness.type("/rebase");
  // op.menu has no "rebase" in its id — it matches on its LABEL, which the
  // filter still reads even though the label lost its column.
  const refiltered = await harness.waitForText("op.menu");
  // No `files.*` binding matches "rebase", so its header must be gone with it.
  expect(refiltered).not.toContain("files");

  await harness.press("RETURN"); // keep the filter, back to list nav
  await harness.press("ESCAPE"); // clear it
  // A binding the filter EXCLUDED coming back is what proves the list is
  // whole again — stronger than waiting for the query text to disappear.
  await harness.waitForText("plan.execute");
  await harness.press("ESCAPE"); // only now does esc close the modal
  await harness.waitForGone("Settings");
});

test("tab cycles theme → options → keys → about; about shows read-only diagnostics", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  isolateGh(); // opening about fires the token probe — keep it off the real gh
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await openAboutTab(harness);
  const about = harness.screen();
  // The read-only rows render: labels + the live version string + the config
  // label (the path itself is env-dependent, so anchor on the label).
  expect(about).toContain("version");
  expect(about).toContain(VERSION); // the actual package.json version
  expect(about).toContain("github token");
  expect(about).toContain("fff");
  expect(about).toContain("config");
  // Never the options tab's live-cycle promise on this display-only tab.
  expect(about).not.toContain("change (live)");

  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
});

test("about: a short terminal windows the rows instead of overdrawing them", async () => {
  // The settings frame is FIXED per terminal (tabListHeight + 8) while the
  // about list grows with the diagnostics — an unwindowed column overflows and
  // yoga draws rows on top of each other. 15 rows is a realistic terminal for
  // this feature's own premise: stage in a pane beside an agent.
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  isolateGh();
  harness = await launchApp(repo, { width: 120, height: 15 });
  await harness.waitForText("[2] Files");

  await openAboutTab(harness);
  const lines = (await harness.waitForText("identity (global)")).split("\n");
  const identity = lines.find((line) => line.includes("identity (global)"))!;
  const hints = lines.find((line) => line.includes("esc close"))!;
  // Each on its own row, and neither on the border: an overdraw interleaves
  // the hint strip with a row, or pushes a row onto the bottom edge.
  expect(identity).not.toContain("esc close");
  expect(identity).not.toContain("└");
  expect(hints).not.toContain("identity");
  // The cursor's row is what the window follows, so the selectable rows are
  // both reachable and the marker is on the first of them.
  expect(lines.find((line) => line.includes("identity (repo)"))!).toContain("▌");

  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
});

test("about: github token row reports 'found via env' when GH_TOKEN is set", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  isolateGh();
  process.env["GH_TOKEN"] = "gh_test_token"; // env wins first — no spawn
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await openAboutTab(harness);
  await harness.waitForText("found via env");

  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
});

test("about: github token row reports 'not found' with no env, no hosts.yml, no gh", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  // Hermetic: isolateGh() empties GH_CONFIG_DIR (no real hosts.yml) and points
  // GH_PATH at a nonexistent exe (the gh spawn ENOENT-fails), so all three
  // discovery paths miss regardless of the developer's machine.
  isolateGh();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await openAboutTab(harness);
  await harness.waitForText("not found");

  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
});

test("about: fff row reports 'disabled (STAGE_NO_FFF)' under the escape hatch", async () => {
  process.env["STAGE_NO_FFF"] = "1";
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  isolateGh();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await openAboutTab(harness);
  await harness.waitForText("disabled (STAGE_NO_FFF)");

  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
});

// ── the "about" tab: git identity editor ─────────────────────────────────────

/** Write a name/email into the pinned global git config — the source for the
 *  identity (global) row and the inherited placeholders. Written directly (not
 *  through git) to keep the setup hermetic and spawn-free. */
function writeGlobalIdentity(name: string, email: string): void {
  fs.writeFileSync(globalConfigFile, `[user]\n\tname = ${name}\n\temail = ${email}\n`);
}

test("about: identity rows show the repo's local identity and the pinned global", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  isolateGh();
  writeGlobalIdentity("Global Dev", "global@example.com");
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await openAboutTab(harness);
  await harness.waitForText("identity (repo)");
  // The fixture's LOCAL identity (Test / test@example.com).
  await harness.waitForText("Test <test@example.com>");
  // The pinned global config — never the developer's real ~/.gitconfig.
  await harness.waitForText("identity (global)");
  await harness.waitForText("Global Dev <global@example.com>");

  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
});

test("about: identity (global) reads 'not set' when the global config is empty", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  isolateGh();
  // No writeGlobalIdentity: the pinned global file does not exist yet.
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await openAboutTab(harness);
  await harness.waitForText("identity (global)");
  await harness.waitForText("Test <test@example.com>"); // repo row set
  await harness.waitForText("not set"); // global row inherits nothing

  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
});

test("about: j/k picks a row, enter opens the prefilled editor, edit + submit writes identity", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  isolateGh();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await openAboutTab(harness);
  await harness.waitForText("Test <test@example.com>"); // repo identity loaded

  // Cursor starts on the repo row (index 0); j → global, k → back to repo.
  await harness.press("j");
  await harness.press("k");
  await harness.press("RETURN");
  await harness.waitForText("Edit git identity (repo)");
  const form = harness.screen();
  expect(form).toContain("Test");
  expect(form).toContain("test@example.com");

  // Tab to the email field, clear the prefill (cursor sits at end), type new.
  await harness.press("TAB");
  for (let i = 0; i < "test@example.com".length; i += 1) {
    await harness.press("BACKSPACE");
  }
  await harness.type("ada@example.com");
  await harness.press("RETURN"); // submit

  // Returned to the settings about tab with the new value shown.
  await harness.waitForText("▌ About");
  await harness.waitForText("Test <ada@example.com>");
  // The real write in the fixture repo.
  expect(repo.git("config user.email").trim()).toBe("ada@example.com");
  expect(repo.git("config user.name").trim()).toBe("Test"); // name untouched

  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
});

test("about: esc from the identity editor returns to settings and writes nothing", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  isolateGh();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await openAboutTab(harness);
  await harness.waitForText("Test <test@example.com>");

  await harness.press("RETURN"); // open the repo editor
  await harness.waitForText("Edit git identity (repo)");
  await harness.press("ESCAPE");

  // Back on the about tab, identity unchanged (await the reopen before the
  // next key — esc must clear the parser's disambiguation window).
  await harness.waitForText("▌ About");
  await harness.waitForText("Test <test@example.com>");
  expect(repo.git("config user.email").trim()).toBe("test@example.com");
  expect(repo.git("config user.name").trim()).toBe("Test");

  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
});

test("about: an unset repo identity prefills empty, showing the inherited value as placeholder", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  isolateGh();
  // Remove the fixture's local identity so the repo scope inherits from global.
  repo.git("config --unset user.name");
  repo.git("config --unset user.email");
  writeGlobalIdentity("Inherited Dev", "inherited@example.com");
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await openAboutTab(harness);
  await harness.waitForText("identity (repo)");
  await harness.waitForText("not set"); // repo scope unset

  await harness.press("RETURN");
  await harness.waitForText("Edit git identity (repo)");
  // Fields are empty; the placeholders show the inherited (effective) value.
  const form = await harness.waitForText("inherited@example.com");
  expect(form).toContain("Inherited Dev");

  await harness.press("ESCAPE");
  await harness.waitForText("▌ About");
  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
});

test("about: submitting the identity editor with both fields empty writes nothing", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  isolateGh();
  // Unset the fixture's local identity so the repo form prefills EMPTY (and no
  // global config, so no placeholder-backed inherited value either).
  repo.git("config --unset user.name");
  repo.git("config --unset user.email");
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await openAboutTab(harness);
  await harness.waitForText("identity (repo)");
  await harness.waitForText("not set"); // repo scope unset, empty form

  await harness.press("RETURN");
  await harness.waitForText("Edit git identity (repo)");
  await harness.press("RETURN"); // submit with both fields still empty

  // The no-op branch: a "nothing to change" notice and a return to the about
  // tab, with NO git write (not even an empty-string write that would blank the
  // key — the regression this guards against).
  await harness.waitForText("nothing to change");
  await harness.waitForText("▌ About");
  const localValue = (key: string): string | null => {
    try {
      return repo.git(`config --local --get ${key}`).trim();
    } catch {
      return null; // unset at the local scope exits non-zero
    }
  };
  expect(localValue("user.name")).toBeNull();
  expect(localValue("user.email")).toBeNull();

  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
});

test("about: j selects the global row, and submitting writes global — not the repo — identity", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  isolateGh();
  writeGlobalIdentity("Global Dev", "global@example.com");
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await openAboutTab(harness);
  await harness.waitForText("Global Dev <global@example.com>"); // global row loaded

  // Cursor starts on repo (index 0); j → the global row.
  await harness.press("j");
  await harness.press("RETURN");
  await harness.waitForText("Edit git identity (global)");
  const form = harness.screen();
  expect(form).toContain("Global Dev"); // prefilled from the global scope
  expect(form).toContain("global@example.com");

  // Change the email, submit.
  await harness.press("TAB");
  for (let i = 0; i < "global@example.com".length; i += 1) {
    await harness.press("BACKSPACE");
  }
  await harness.type("new@example.com");
  await harness.press("RETURN"); // submit

  await harness.waitForText("▌ About");
  // The notice names the value WRITTEN AT THE GLOBAL SCOPE (global name
  // untouched + new global email), never git's unscoped effective value, which
  // the local override "Test <test@example.com>" would otherwise shadow in.
  await harness.waitForText("identity set: Global Dev <new@example.com> (global)");
  // The real writes: the pinned global config changed (name untouched, email
  // replaced), the repo's local identity untouched.
  const globalConfig = fs.readFileSync(globalConfigFile, "utf8");
  expect(globalConfig).toContain("new@example.com");
  expect(globalConfig).toContain("Global Dev");
  expect(globalConfig).not.toContain("global@example.com");
  expect(repo.git("config --local user.email").trim()).toBe("test@example.com");

  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
});

test("options: the update-check row toggles and persists under update.check", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press(";");
  await harness.waitForText("Settings");
  await harness.press("TAB");
  await harness.waitForText("▌ Options");
  await gotoOption(harness, "Update check");
  // Ships default-ON, but the harness launches it OFF (a hermetic test must not
  // reach github.com), so the toggle here runs off → on.
  await harness.press(" ");
  await harness.waitForText("‹ on ›");

  // The nested path is the point: a flat "updateCheck" key would be ignored on
  // the next load (CONFIG_PATHS owns the on-disk shape).
  const saved = await savedConfig();
  expect(saved.update.check).toBe(true);
  expect(saved.updateCheck).toBeUndefined();
});

test("options: toggling update check ON does not fire a check mid-session", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  let calls = 0;
  harness = await launchApp(repo, {
    width: 170,
    updateCheck: false,
    checkUpdate: async () => {
      calls += 1;
      return { tag: "v9.9.9", command: "stage update" };
    },
  });
  await harness.waitForText("[2] Files");

  await harness.press(";");
  await harness.waitForText("Settings");
  await harness.press("TAB");
  await harness.waitForText("▌ Options");
  await gotoOption(harness, "Update check");
  await harness.press(" ");
  await harness.waitForText("‹ on ›");

  // useUpdateCheck latches `enabled` at MOUNT: without that, this toggle would
  // fire a live check and pop its notice over the modal the user is standing in.
  expect(calls).toBe(0);
  expect(harness.screen()).not.toContain("v9.9.9");
});
