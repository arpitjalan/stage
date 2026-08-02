/**
 * End-to-end config key overrides: the live table is mutated the same way
 * main.tsx does at startup, then the real <App> must dispatch, advertise, and
 * refuse keys accordingly.
 */

import { describe, afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { setBindingAvailability, setKeyOverrides } from "../src/ui/keys";
import { createFixtureRepo, launchApp, seedBasicRepo, type AppHarness } from "./harness";

let harness: AppHarness | null = null;

afterEach(async () => {
  await harness?.dispose();
  harness = null;
  // Overrides mutate the shared module table; never leak into other files.
  expect(setKeyOverrides({})).toEqual([]);
  setBindingAvailability([]);
});

test("overridden stage key drives dispatch, footer, and disabled hints end to end", async () => {
  expect(setKeyOverrides({ "files.stage": "x", "files.stash": "<disabled>" })).toEqual([]);

  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write(
    "src/app.ts",
    fs.readFileSync(path.join(repo.root, "src/app.ts"), "utf8") + "const extra = 2;\n",
  );
  harness = await launchApp(repo, { width: 170 });
  const frame = await harness.waitForText("src/app.ts");

  // Footer tells the truth about the effective keys.
  expect(frame).toContain("x stage/unstage");
  expect(frame).not.toContain("space stage/unstage");
  expect(frame).not.toContain("s stash");

  // The old key is dead, the new key stages — verified against the real index.
  await harness.press(" ");
  expect(harness.repo.git("diff --cached --numstat")).not.toContain("src/app.ts");
  await harness.press("x");
  await harness.waitForText("staged src/app.ts");
  expect(harness.repo.git("diff --cached --numstat")).toContain("src/app.ts");

  // The disabled stash key does nothing.
  await harness.press("s");
  expect(harness.screen()).not.toContain("Stash all changes");
});

test("the settings keys tab shows override state with live displays", async () => {
  expect(setKeyOverrides({ "files.stage": "x", "files.stash": "<disabled>" })).toEqual([]);

  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  harness = await launchApp(repo, {
    width: 170,
    keyOverrides: { "files.stage": "x", "files.stash": "<disabled>" },
  });
  await harness.waitForText("[2] Files");

  await harness.press(";");
  await harness.waitForText("Settings");
  await harness.press("TAB");
  await harness.press("TAB"); // theme → options → keys
  await harness.waitForText("▌ Keys");

  // The bindings window past one screen; the filter narrows to the files.sta*
  // rows (stage, stash, statusFilter — table order, not alphabetical).
  await harness.type("/files.sta");
  const frame = await harness.waitForText("files.stage");
  // The override marker is a glyph, not a spelled-out column: the pane it used
  // to occupy went to the nav. A rebound row keeps its live key and gains a
  // "*"; a disabled one shows "—" (in the removed color) and the same mark.
  expect(frame).toContain("files.stage             stage/unstage              x              *");
  expect(frame).toContain("files.stash             stash                      —              *");
  // Untouched rows carry neither.
  expect(frame).toContain("files.stageAll          toggle all                 a");
  expect(frame).not.toContain(
    "files.stageAll          toggle all                 a              *",
  );

  await harness.press("RETURN"); // keep the filter
  await harness.press(">"); // list.last inside the narrowed rows
  await harness.waitForText("▌ files.statusFilter");

  await harness.press("ESCAPE"); // clears the kept filter
  await harness.waitForGone("/files.sta"); // settle: back-to-back escapes merge
  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
});

describe("a boot-time keybinding collision", () => {
  test("opens a modal on defaults, and dropping the override applies the rest", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    // `;` is global.settings, so this entry would leave settings unreachable.
    // The second entry is innocent and must survive the fix.
    harness = await launchApp(repo, {
      keyConflict: {
        victim: "global.settings",
        burier: "global.commit",
        overrideId: "global.commit",
      },
    });
    await harness.waitForText("global.settings is unreachable");
    expect(harness.screen()).toContain("global.commit");
    expect(harness.screen()).toContain("rebind global.settings");

    // r goes to the buried row in the keys tab, where enter records.
    await harness.press("r");
    await harness.waitForText("▌ Keys");
    expect(harness.screen()).toContain("global.settings");
  });

  test("esc is allowed but says the keymap is at defaults", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo, {
      keyConflict: {
        victim: "global.settings",
        burier: "global.commit",
        overrideId: "global.commit",
      },
    });
    await harness.waitForText("global.settings is unreachable");
    await harness.press("ESCAPE");
    await harness.waitForText("keybindings are at defaults");
  });
});
