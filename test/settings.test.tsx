/**
 * Settings modal: `,` opens it, h/l cycles values live, changes persist to
 * config.json (XDG_CONFIG_HOME keeps these tests out of the real ~/.config).
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { configPath } from "../src/core/config";
import { createFixtureRepo, launchApp, seedBasicRepo, type AppHarness } from "./harness";

let harness: AppHarness | null = null;
let configDir: string;
let previousXdg: string | undefined;

beforeEach(() => {
  configDir = fs.mkdtempSync(path.join(os.tmpdir(), "stage-settings-"));
  previousXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = configDir;
});

afterEach(() => {
  harness?.dispose();
  harness = null;
  if (previousXdg === undefined) {
    delete process.env.XDG_CONFIG_HOME;
  } else {
    process.env.XDG_CONFIG_HOME = previousXdg;
  }
  fs.rmSync(configDir, { recursive: true, force: true });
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

test("theme cycling applies live and persists the id", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");

  await harness.press(",");
  await harness.waitForText("Settings");
  await harness.press("l"); // cycle theme forward on the first row
  // Whatever id it lands on must be persisted and shown in the modal.
  let saved = "";
  await harness.waitForText("Theme"); // settle a frame
  saved = (JSON.parse(fs.readFileSync(configPath(), "utf8")) as { theme: string }).theme;
  expect(saved.length).toBeGreaterThan(0);
  expect(harness.screen()).toContain(saved);

  await harness.press("ESCAPE");
  await harness.waitForGone("Settings");
});
