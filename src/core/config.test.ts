import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { configPath, loadConfig, saveConfig } from "./config";

// configPath honors XDG_CONFIG_HOME (the platform convention), which also
// keeps these tests away from the real ~/.config.
let configDir: string;
let previousXdg: string | undefined;

beforeEach(() => {
  configDir = fs.mkdtempSync(path.join(os.tmpdir(), "stage-config-"));
  previousXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = configDir;
});

afterEach(() => {
  if (previousXdg === undefined) {
    delete process.env.XDG_CONFIG_HOME;
  } else {
    process.env.XDG_CONFIG_HOME = previousXdg;
  }
  fs.rmSync(configDir, { recursive: true, force: true });
});

describe("config", () => {
  test("missing file loads defaults; saveConfig creates it", async () => {
    expect(await loadConfig()).toEqual({
      theme: undefined,
      diffLayout: undefined,
      keys: undefined,
    });
    await saveConfig({ theme: "nord", diffLayout: "stack" });
    const loaded = await loadConfig();
    expect(loaded.theme).toBe("nord");
    expect(loaded.diffLayout).toBe("stack");
  });

  test("saveConfig preserves keys this version does not know about", async () => {
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    fs.writeFileSync(
      configPath(),
      JSON.stringify({
        theme: "dracula",
        keys: { "files.stage": "x" },
        futureSetting: { nested: true },
      }),
    );
    await saveConfig({ diffLayout: "split" });
    const raw = JSON.parse(fs.readFileSync(configPath(), "utf8"));
    expect(raw.theme).toBe("dracula");
    expect(raw.keys).toEqual({ "files.stage": "x" });
    expect(raw.futureSetting).toEqual({ nested: true });
    expect(raw.diffLayout).toBe("split");
  });

  test("invalid diffLayout values load as undefined (auto)", async () => {
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    fs.writeFileSync(configPath(), JSON.stringify({ diffLayout: "sideways" }));
    expect((await loadConfig()).diffLayout).toBeUndefined();
  });
});
