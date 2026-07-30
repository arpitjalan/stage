/**
 * End-to-end config key overrides: the live table is mutated the same way
 * main.tsx does at startup, then the real <App> must dispatch, advertise, and
 * refuse keys accordingly.
 */

import { afterEach, expect, test } from "bun:test";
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
  await harness.waitForText("[ keys ]");

  // The bindings window past one screen; the filter narrows to the files.sta*
  // rows (stage, stash, statusFilter — table order, not alphabetical).
  await harness.type("/files.sta");
  const frame = await harness.waitForText("files.stage");
  expect(frame).toContain("custom"); // the override marker
  expect(frame).toContain("x"); // the LIVE display, not the default "space"
  expect(frame).toContain("files.stash");
  expect(frame).toContain("disabled");

  await harness.press("RETURN"); // keep the filter
  await harness.press(">"); // list.last inside the narrowed rows
  await harness.waitForText("▌ files.statusFilter");

  await harness.press("ESCAPE"); // clears the kept filter
  await harness.waitForGone("/files.sta"); // settle: back-to-back escapes merge
  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
});
