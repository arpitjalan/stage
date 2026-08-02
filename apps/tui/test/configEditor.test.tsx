/**
 * Config-in-$EDITOR: `e` in the settings modal suspends the TUI, runs $EDITOR
 * on config.json, and reloads it on return — settings apply live, key
 * overrides re-validate all-or-nothing (invalid = keep the old table, never
 * exit mid-session). $EDITOR is a script here, exactly how git tests fake it.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { setKeyOverrides } from "../src/ui/keys";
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
let savedVisual: string | undefined;
let savedEditor: string | undefined;
let savedGitEditor: string | undefined;

beforeEach(() => {
  restoreConfigHome = claimTempConfigHome("stage-editor-");
  savedVisual = process.env.VISUAL;
  savedEditor = process.env.EDITOR;
  savedGitEditor = process.env.GIT_EDITOR;
  delete process.env.VISUAL; // VISUAL and GIT_EDITOR outrank EDITOR — tests pin EDITOR
  delete process.env.GIT_EDITOR;
  // These tests assert default footer keys, so force the shared table to a
  // clean baseline instead of trusting every other file's afterEach.
  expect(setKeyOverrides({})).toEqual([]);
});

afterEach(async () => {
  await harness?.dispose();
  harness = null;
  process.env.VISUAL = savedVisual;
  process.env.EDITOR = savedEditor;
  process.env.GIT_EDITOR = savedGitEditor;
  if (savedVisual === undefined) delete process.env.VISUAL;
  if (savedEditor === undefined) delete process.env.EDITOR;
  if (savedGitEditor === undefined) delete process.env.GIT_EDITOR;
  // A reload may have mutated the shared binding table; never leak it.
  expect(setKeyOverrides({})).toEqual([]);
  restoreConfigHome();
});

function installEditor(root: string, script: string): void {
  const file = path.join(root, "fake-editor.sh");
  // Editors are invoked like real ones — `editor [flags] -- <file>` — so the
  // fake binds the LAST argument as $1 before running the script body.
  fs.writeFileSync(file, `#!/bin/sh\nfor _arg; do :; done\nset -- "$_arg"\n${script}\n`);
  fs.chmodSync(file, 0o755);
  process.env.EDITOR = file;
}

test("e reloads the edited config: settings, theme, and keybindings apply live", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  installEditor(
    repo.root,
    `cat > "$1" <<'EOF'
{ "gui": { "theme": "catppuccin-mocha", "wrap": false }, "git": { "pull": { "mode": "rebase" } }, "keybinding": { "files.stage": "x" } }
EOF`,
  );
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("space stage/unstage"); // pre-edit footer

  await harness.press(";");
  await harness.waitForText("Settings");
  await harness.press("e");

  // The reload landed: notice, checkmark AND cursor on the new theme.
  await harness.waitForText("config.json applied");
  await harness.waitForText("▌ ✓ catppuccin-mocha");

  await harness.press("TAB");
  // The ‹ › marks show on the CURSOR row alone, so walk to each row asserted.
  await gotoOption(harness, "Wrap lines");
  expect(harness.screen()).toContain("‹ off ›");
  // A hand-edited pullMode applies live too (applyLoadedConfig resets it).
  await gotoOption(harness, "Pull mode");
  expect(harness.screen()).toContain("‹ rebase ›");

  await harness.press("TAB");
  await harness.waitForText("▌ Keys");
  await harness.type("/files.stage");
  // The reloaded override shows as the "*" mark beside the live key.
  const keysFrame = await harness.waitForText("x *");
  expect(keysFrame).toContain("files.stage");

  await harness.press("ESCAPE"); // clears the filter (still editing)
  await harness.waitForGone("/files.stage"); // settle: back-to-back escapes merge
  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
  // The footer recomputed from the mutated table (the hintsVersion bump).
  // Generous attempts: the 3s notice owns the footer line until it expires.
  await harness.waitForText("x stage/unstage", 150);
  expect(harness.screen()).not.toContain("space stage/unstage");
});

test("invalid keys in the edited config keep the old table; other settings still apply", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  installEditor(
    repo.root,
    `cat > "$1" <<'EOF'
{ "gui": { "wrap": false }, "keybinding": { "not.a.binding": "x" } }
EOF`,
  );
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("space stage/unstage");

  await harness.press(";");
  await harness.waitForText("Settings");
  await harness.press("e");

  await harness.waitForText('✗ invalid "keybinding" in config.json');
  await harness.press("TAB");
  await gotoOption(harness, "Wrap lines");
  expect(harness.screen()).toContain("‹ off ›"); // wrap applied despite bad keys

  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
  // Old table survived (footer surfaces once the 3s notice expires).
  await harness.waitForText("space stage/unstage", 150);
});

test("a reload without a theme key keeps the session theme (not the default)", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  // The editor REPLACES the file, dropping the theme key the modal commit
  // just wrote — the session theme must survive (--theme flags and modal
  // commits aren't recorded in the file the user is editing).
  installEditor(repo.root, `printf '{ "gui": { "wrap": false } }' > "$1"`);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press(";");
  await harness.waitForText("Settings");
  await harness.type("/catppuccin-lat");
  await harness.waitForText("1/1");
  await harness.press("RETURN"); // keep filter
  await harness.press("RETURN"); // commit catppuccin-latte
  await harness.waitForText("✓ catppuccin-latte");

  await harness.press("e");
  await harness.waitForText("config.json applied");
  // Cursor re-enters on the committed theme — which must still be latte.
  await harness.waitForText("▌ ✓ catppuccin-latte");

  await harness.press("TAB");
  await gotoOption(harness, "Wrap lines");
  expect(harness.screen()).toContain("‹ off ›"); // the reload did land
});

test("a reload moves the sidebar to the edited side", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  installEditor(repo.root, `printf '{ "gui": { "sidebarSide": "right" } }' > "$1"`);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");
  expect(harness.locateText("[2] Files").x).toBeLessThan(85);

  await harness.press(";");
  await harness.waitForText("Settings");
  await harness.press("e");
  await harness.waitForText("config.json applied");
  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");

  // The reload is the only thing that can move it — no restart in between.
  await harness.waitUntil(
    () => harness!.locateText("[2] Files").x > 85,
    "the reload crossed the sidebar",
  );
});

test("a reload applies screenMode — App state, not a persisted setting", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  // screenMode lives in App state (the +/_ cycle never persists), so it is the
  // one key applyLoadedConfig cannot reach; without its own callback the
  // reload's "config.json applied" would be false for exactly this edit.
  installEditor(repo.root, `printf '{ "gui": { "screenMode": "full" } }' > "$1"`);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[3] Branches"); // the normal stacked sidebar

  await harness.press(";");
  await harness.waitForText("Settings");
  await harness.press("e");
  await harness.waitForText("config.json applied");
  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");

  // Full: the focused panel is alone and the main pane is gone.
  await harness.waitUntil(() => !harness!.screen().includes("[3] Branches"), "grown by the reload");
  expect(harness.screen()).toContain("[2] Files");

  // Still a live cycle afterwards, not a pinned layout.
  await harness.press("+");
  await harness.waitUntil(() => harness!.screen().includes("[3] Branches"), "cycles after reload");
});

test("a config left as invalid JSON is refused — no silent reset to defaults", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  installEditor(repo.root, `printf '{ "gui": { "wrap": fal' > "$1"`); // typo'd mid-edit
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press(";");
  await harness.waitForText("Settings");
  await harness.press("TAB");
  await gotoOption(harness, "Wrap lines");

  await harness.press("e");
  await harness.waitForText("✗ config.json is not valid JSON — config unchanged");
  expect(harness.screen()).toContain("‹ on ›"); // session kept, not defaulted
});

test("an aborting editor (exit 1) changes nothing", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  installEditor(repo.root, `exit 1`);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press(";");
  await harness.waitForText("Settings");
  await harness.press("TAB"); // options tab
  await gotoOption(harness, "Wrap lines");
  expect(harness.screen()).toContain("‹ on ›");

  await harness.press("e");
  await harness.waitForText("✗ editor exited with 1 — config unchanged");
  expect(harness.screen()).toContain("‹ on ›"); // wrap untouched
});
