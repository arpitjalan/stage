/**
 * In-app keybinding recorder (settings keys tab): enter records the next
 * keypress as the selected binding's key, d disables, u resets to default.
 * Changes hit the LIVE table (dispatch + footer), persist to config.json's
 * "keybinding" section (lazygit's own name), and re-validate all-or-nothing.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import { configPath, flushConfigWrites } from "../src/core/config";
import { setKeyOverrides } from "../src/ui/keys";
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
  restoreConfigHome = claimTempConfigHome("stage-recorder-");
  // Recorder actions mutate the shared table; start from a clean baseline.
  expect(setKeyOverrides({})).toEqual([]);
});

afterEach(async () => {
  await harness?.dispose();
  harness = null;
  expect(setKeyOverrides({})).toEqual([]);
  // A straggler write after teardown would land in the NEXT sandbox.
  await flushConfigWrites();
  restoreConfigHome();
});

const savedKeys = () =>
  fs.existsSync(configPath())
    ? (JSON.parse(fs.readFileSync(configPath(), "utf8")).keybinding ?? {})
    : {};

/** The config write is fire-and-forget behind the notice — poll for it. */
async function waitForSavedKey(id: string, value: string | undefined) {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    if (savedKeys()[id] === value) {
      return;
    }
    await Bun.sleep(20);
  }
  expect(savedKeys()[id]).toBe(value);
}

async function openKeysTab(width = 170) {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("dirty.txt", "make the files panel non-empty\n");
  harness = await launchApp(repo, { width });
  await harness.waitForText("[2] Files");
  await harness.press(";");
  await harness.waitForText("Settings");
  await harness.press("TAB");
  await harness.press("TAB");
  await harness.waitForText("▌ Keys");
  return harness;
}

test("enter records the next keypress: live dispatch, footer, and config all follow", async () => {
  const app = await openKeysTab();

  await app.type("/files.stage"); // narrows to files.stage + files.stageAll
  await app.waitForText("▌ files.stage");
  await app.press("RETURN"); // keep filter
  await app.press("RETURN"); // start recording
  await app.waitForText("press a key…");

  await app.press("x");
  await app.waitForText("files.stage = x");
  await waitForSavedKey("files.stage", "x");

  await app.press("ESCAPE"); // clear kept filter
  await app.waitForGone("/files.stage"); // settle: back-to-back escapes merge
  await app.press("ESCAPE"); // close modal
  await app.waitForGone("Settings");
  await app.waitForText("x stage/unstage", 150); // footer follows the table

  // The recorded key actually dispatches; the old one is dead.
  await app.press(" ");
  expect(app.repo.git("diff --cached --numstat")).not.toContain("dirty.txt");
  await app.press("x");
  await app.waitForText("staged dirty.txt");
});

test("recording a key that another binding uses warns but applies", async () => {
  const app = await openKeysTab();

  await app.type("/files.stage");
  await app.waitForText("▌ files.stage");
  await app.press("RETURN");
  await app.press("RETURN");
  await app.waitForText("press a key…");

  // `v` is bound in several OTHER contexts (select mode, staging, the shared
  // list row) but taking it kills nothing: list.rangeToggle still answers `v`
  // from every panel whose own rows leave it alone. So this stays the
  // informational path — warn, then apply.
  await app.press("v");
  await app.waitForText("also bound:");
  await waitForSavedKey("files.stage", "v");
});

test("recording a key that would DISABLE another binding is refused, not saved", async () => {
  const app = await openKeysTab();

  await app.type("/files.stage");
  await app.waitForText("▌ files.stage");
  await app.press("RETURN");
  await app.press("RETURN");
  await app.waitForText("press a key…");

  // `a` is files.stageAll, which exists ONLY in this panel — and files.stage
  // sits above it, so it would answer `a` first and leave toggle-all
  // unreachable. Refusing beats the old behaviour (warn, then apply), because
  // one keypress must not cost a verb the user never mentioned.
  await app.press("a");
  await app.waitForText("would be unreachable");
  expect(app.screen()).toContain("files.stageAll");
  // Nothing reached the file: applyBindingChange validates BEFORE it saves, so
  // config.json can never hold a keymap the next launch would refuse.
  await flushConfigWrites();
  expect(savedKeys()["files.stage"]).toBeUndefined();
});

test("esc cancels recording without touching anything", async () => {
  const app = await openKeysTab();

  await app.press("RETURN"); // record the first visible binding
  await app.waitForText("press a key…");
  await app.press("ESCAPE");
  await app.waitForGone("press a key…");
  expect(app.screen()).toContain("Settings"); // modal stayed open
  expect(savedKeys()).toEqual({});
});

test("d disables, u restores the default — table and file in lockstep", async () => {
  const app = await openKeysTab();

  await app.type("/files.stash");
  await app.waitForText("▌ files.stash");
  await app.press("RETURN"); // keep filter
  await app.press("d");
  await app.waitForText("files.stash disabled");
  await waitForSavedKey("files.stash", "<disabled>");
  await app.waitForText("—"); // the disabled marker in the row

  await app.press("u");
  await app.waitForText("files.stash reset to default");
  await waitForSavedKey("files.stash", undefined);

  await app.press("u"); // resetting a default is a friendly no-op
  await app.waitForText("already uses its default");
});

test("global.settings cannot be disabled — it is the only way back in", async () => {
  const app = await openKeysTab();

  await app.type("/global.settings");
  await app.waitForText("▌ global.settings");
  await app.press("RETURN"); // keep filter
  await app.press("d");
  await app.waitForText("cannot be disabled");
  expect(savedKeys()["global.settings"]).toBeUndefined();
  // Recording a NEW key for it stays allowed (remap, don't remove).
  await app.press("RETURN");
  await app.waitForText("press a key…");
  await app.press("ESCAPE");
  await app.waitForGone("press a key…");
});

test("recording a key the default already covers restores the default, not custom", async () => {
  const app = await openKeysTab();

  await app.type("/global.quit");
  await app.waitForText("▌ global.quit");
  await app.press("RETURN"); // keep filter
  await app.press("RETURN"); // record
  await app.waitForText("press a key…");
  await app.press("Z");
  await app.waitForText("global.quit = Z");
  await waitForSavedKey("global.quit", "Z");
  // The override marker is a "*" beside the live key, not a spelled-out
  // column — the row reads "global.quit  quit  Z  *".
  await app.waitForText("Z              *");

  await app.press("RETURN"); // record again — back to the default key
  await app.waitForText("press a key…");
  await app.press("q");
  await app.waitForText("default restored");
  await waitForSavedKey("global.quit", undefined);
  // NOT a bare "*" — the branch panel's current-branch marker is one too.
  expect(app.screen()).toContain("global.quit             quit                       q");
  expect(app.screen()).not.toContain("q              *");

  await app.press("RETURN"); // recording the default with NO override: no-op
  await app.waitForText("press a key…");
  await app.press("q");
  await app.waitForText("already uses q by default");
  expect(savedKeys()).toEqual({});
});

test("backspace past an empty filter dismisses it, like the panel bars", async () => {
  const app = await openKeysTab();

  await app.type("/x");
  await app.waitForText("/x▎");
  await app.press("BACKSPACE"); // deletes the x, still editing
  await app.waitForText("/▎");
  await app.press("BACKSPACE"); // past empty: dismisses the filter
  await app.waitForGone("/▎");
  // esc now closes the modal directly — nothing left to clear first.
  await app.press("ESCAPE");
  await app.waitForGone("Settings");
});

test("special keys record with their notation spellings", async () => {
  const app = await openKeysTab();

  await app.type("/global.refresh");
  await app.waitForText("▌ global.refresh");
  await app.press("RETURN"); // keep filter
  await app.press("RETURN"); // record
  await app.waitForText("press a key…");
  await app.press("s", { ctrl: true });
  await app.waitForText("global.refresh = <c-s>");
  await waitForSavedKey("global.refresh", "<c-s>");
});
