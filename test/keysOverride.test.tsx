/**
 * End-to-end config key overrides: the live table is mutated the same way
 * main.tsx does at startup, then the real <App> must dispatch, advertise, and
 * refuse keys accordingly.
 */

import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { setKeyOverrides } from "../src/ui/keys";
import { createFixtureRepo, launchApp, seedBasicRepo, type AppHarness } from "./harness";

let harness: AppHarness | null = null;

afterEach(() => {
  harness?.dispose();
  harness = null;
  // Overrides mutate the shared module table; never leak into other files.
  expect(setKeyOverrides({})).toEqual([]);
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

test("the settings keys tab lists overrides with their live displays", async () => {
  expect(setKeyOverrides({ "files.stage": "x", "files.stash": "<disabled>" })).toEqual([]);

  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  harness = await launchApp(repo, {
    width: 170,
    keyOverrideIds: ["files.stage", "files.stash"],
  });
  await harness.waitForText("[2] Files");

  await harness.press(",");
  await harness.waitForText("Settings");
  await harness.press("TAB");
  await harness.press("TAB"); // theme → options → keys
  const frame = await harness.waitForText("[ keys ]");
  expect(frame).toContain("files.stage");
  expect(frame).toContain("x"); // the LIVE display, not the default "space"
  expect(frame).toContain("files.stash");
  expect(frame).toContain("disabled");
  expect(frame).not.toContain("no overrides");

  await harness.press("G"); // list.last works on the keys tab too
  await harness.waitForText("▌ files.stash");

  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
});
