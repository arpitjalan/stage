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
        gui: { theme: "dracula", futureGuiSetting: 1 },
        keybinding: { "files.stage": "x" },
        futureSetting: { nested: true },
      }),
    );
    await saveConfig({ diffLayout: "split" });
    const raw = JSON.parse(fs.readFileSync(configPath(), "utf8"));
    expect(raw.gui.theme).toBe("dracula");
    expect(raw.keybinding).toEqual({ "files.stage": "x" });
    // A sibling INSIDE the section a save touches must survive too — the deep
    // set is what makes that true; a shallow spread would drop it.
    expect(raw.gui.futureGuiSetting).toBe(1);
    expect(raw.futureSetting).toEqual({ nested: true });
    expect(raw.gui.diffLayout).toBe("split");
  });

  test("themeLight/themeDark load as strings, anything else as undefined", async () => {
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    fs.writeFileSync(
      configPath(),
      JSON.stringify({ gui: { theme: "auto", themeLight: "catppuccin-latte", themeDark: 7 } }),
    );
    const loaded = await loadConfig();
    expect(loaded.theme).toBe("auto");
    expect(loaded.themeLight).toBe("catppuccin-latte");
    expect(loaded.themeDark).toBeUndefined();
  });

  test("customCommands with prompts parse structurally (deeper checks at compile)", async () => {
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    fs.writeFileSync(
      configPath(),
      JSON.stringify({
        customCommands: [
          {
            key: "b",
            context: "branches",
            command: "git checkout -b {{.Form.kind}}/{{.Form.name}}",
            prompts: [
              {
                type: "menu",
                key: "kind",
                title: "Kind?",
                options: [{ value: "feature" }, { value: "hotfix", label: "Hot fix" }, { bad: 1 }],
              },
              { type: "input", key: "name", title: "Name?" },
              "not an object",
              { key: 7 }, // missing type/title → coerced to ""
            ],
          },
          { key: "x", context: "files", command: "echo hi" }, // no prompts
        ],
      }),
    );
    const loaded = await loadConfig();
    expect(loaded.customCommands).toEqual([
      {
        key: "b",
        context: "branches",
        command: "git checkout -b {{.Form.kind}}/{{.Form.name}}",
        output: undefined,
        description: undefined,
        prompts: [
          {
            type: "menu",
            key: "kind",
            title: "Kind?",
            // The malformed { bad: 1 } option (no string value) is dropped.
            options: [
              { value: "feature", label: undefined },
              { value: "hotfix", label: "Hot fix" },
            ],
          },
          { type: "input", key: "name", title: "Name?" },
          // "not an object" is skipped; the { key: 7 } entry coerces to blanks.
          { type: "", key: "", title: "" },
        ],
      },
      {
        key: "x",
        context: "files",
        command: "echo hi",
        output: undefined,
        description: undefined,
        prompts: undefined,
      },
    ]);
  });

  test("services loads string→string entries; non-strings and empties drop", async () => {
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    fs.writeFileSync(
      configPath(),
      JSON.stringify({
        services: {
          "git.acme.com": "github:git.acme.com",
          "bad.example.com": 7, // non-string value dropped
        },
      }),
    );
    expect((await loadConfig()).services).toEqual({ "git.acme.com": "github:git.acme.com" });

    fs.writeFileSync(configPath(), JSON.stringify({ services: {} }));
    expect((await loadConfig()).services).toBeUndefined();

    fs.writeFileSync(configPath(), JSON.stringify({ services: "nope" }));
    expect((await loadConfig()).services).toBeUndefined();
  });

  test("a menuFromCommand prompt keeps its command and filter strings", async () => {
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    fs.writeFileSync(
      configPath(),
      JSON.stringify({
        customCommands: [
          {
            key: "b",
            context: "global",
            command: "git checkout {{.Form.branch}}",
            prompts: [
              {
                type: "menuFromCommand",
                key: "branch",
                title: "Checkout?",
                command: "git branch --format='%(refname:short)'",
                filter: "^(\\S+)",
                options: 7, // wrong type → dropped, not fatal
              },
            ],
          },
        ],
      }),
    );
    const loaded = await loadConfig();
    expect(loaded.customCommands![0]!.prompts).toEqual([
      {
        type: "menuFromCommand",
        key: "branch",
        title: "Checkout?",
        command: "git branch --format='%(refname:short)'",
        filter: "^(\\S+)",
      },
    ]);
  });

  test("invalid diffLayout values load as undefined (auto)", async () => {
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    fs.writeFileSync(configPath(), JSON.stringify({ diffLayout: "sideways" }));
    expect((await loadConfig()).diffLayout).toBeUndefined();
  });

  test("screenMode round-trips; invalid values load as undefined (normal)", async () => {
    await saveConfig({ screenMode: "full" });
    expect((await loadConfig()).screenMode).toBe("full");
    for (const bad of ["gigantic", true, 1, null]) {
      fs.writeFileSync(configPath(), JSON.stringify({ screenMode: bad }));
      expect((await loadConfig()).screenMode).toBeUndefined();
    }
  });

  test("pullMode round-trips; invalid values load as undefined (auto)", async () => {
    await saveConfig({ pullMode: "rebase" });
    expect((await loadConfig()).pullMode).toBe("rebase");
    for (const bad of ["fast-forward", true, 1, null]) {
      fs.writeFileSync(configPath(), JSON.stringify({ pullMode: bad }));
      expect((await loadConfig()).pullMode).toBeUndefined();
    }
  });

  test("branch sort orders round-trip; invalid values load as undefined", async () => {
    await saveConfig({ branchSort: "recency", remoteBranchSort: "alphabetical" });
    const loaded = await loadConfig();
    expect(loaded.branchSort).toBe("recency");
    expect(loaded.remoteBranchSort).toBe("alphabetical");
    // "recency" is meaningless for remotes (the reflog records local checkouts
    // only), so it must be rejected there while staying valid for branches.
    for (const bad of ["recent", "recency", true, 1, null]) {
      fs.writeFileSync(configPath(), JSON.stringify({ remoteBranchSort: bad }));
      expect((await loadConfig()).remoteBranchSort).toBeUndefined();
    }
    for (const bad of ["newest", false, 2, null]) {
      fs.writeFileSync(configPath(), JSON.stringify({ branchSort: bad }));
      expect((await loadConfig()).branchSort).toBeUndefined();
    }
  });

  test("sidebarWidth round-trips; out-of-bounds and non-numeric values are dropped", async () => {
    await saveConfig({ sidebarWidth: 0.35 });
    expect((await loadConfig()).sidebarWidth).toBe(0.35);
    // Hand-edited off-preset values inside the bounds are kept as-is.
    fs.writeFileSync(configPath(), JSON.stringify({ gui: { sidePanelWidth: 0.33 } }));
    expect((await loadConfig()).sidebarWidth).toBe(0.33);
    for (const bad of [0.05, 0.9, "wide", null]) {
      fs.writeFileSync(configPath(), JSON.stringify({ gui: { sidePanelWidth: bad } }));
      expect((await loadConfig()).sidebarWidth).toBeUndefined();
    }
  });

  test("the expanded-panel keys round-trip under lazygit's names", async () => {
    await saveConfig({ expandFocusedPanel: true, expandedPanelWeight: 3 });
    const raw = JSON.parse(fs.readFileSync(configPath(), "utf8"));
    expect(raw.gui.expandFocusedSidePanel).toBe(true);
    expect(raw.gui.expandedSidePanelWeight).toBe(3);
    expect((await loadConfig()).expandFocusedPanel).toBe(true);
    expect((await loadConfig()).expandedPanelWeight).toBe(3);
    // Off-preset weights inside the bounds are kept.
    fs.writeFileSync(configPath(), JSON.stringify({ gui: { expandedSidePanelWeight: 2.7 } }));
    expect((await loadConfig()).expandedPanelWeight).toBe(2.7);
    // CLAMPED, not dropped — the divergence from every other numeric reader
    // here. lazygit ships this key unvalidated and its users write 8; falling
    // back to the default 2 would answer "as big as it goes" with "barely
    // bigger", and say nothing about it.
    for (const [written, loaded] of [
      [8, 4],
      [10, 4],
      [4.5, 4],
      [0.5, 1],
      [0, 1],
      [-3, 1],
    ] as const) {
      fs.writeFileSync(configPath(), JSON.stringify({ gui: { expandedSidePanelWeight: written } }));
      expect((await loadConfig()).expandedPanelWeight).toBe(loaded);
    }
    // Non-numbers have no range to be pulled into, so they still fall back.
    for (const bad of ["big", null, true, [], {}]) {
      fs.writeFileSync(configPath(), JSON.stringify({ gui: { expandedSidePanelWeight: bad } }));
      expect((await loadConfig()).expandedPanelWeight).toBeUndefined();
    }
  });

  test("sidebarSide round-trips; anything but left/right is dropped", async () => {
    await saveConfig({ sidebarSide: "right" });
    expect((await loadConfig()).sidebarSide).toBe("right");
    for (const bad of ["top", "", true, null]) {
      fs.writeFileSync(configPath(), JSON.stringify({ gui: { sidebarSide: bad } }));
      expect((await loadConfig()).sidebarSide).toBeUndefined();
    }
  });

  test("diffContext / scrollSpeed / confirmOnQuit round-trip and validate", async () => {
    await saveConfig({
      diffContext: 0,
      scrollSpeed: 5,
      confirmOnQuit: true,
      transparentBackground: true,
    });
    const loaded = await loadConfig();
    expect(loaded.diffContext).toBe(0); // 0 is a valid value, not "missing"
    expect(loaded.scrollSpeed).toBe(5);
    expect(loaded.confirmOnQuit).toBe(true);
    expect(loaded.transparentBackground).toBe(true);
    // Non-integers, out-of-range, and wrong types all fall back to defaults.
    fs.writeFileSync(
      configPath(),
      JSON.stringify({ diffContext: 2.5, scrollSpeed: 0, confirmOnQuit: "yes" }),
    );
    const invalid = await loadConfig();
    expect(invalid.diffContext).toBeUndefined();
    expect(invalid.scrollSpeed).toBeUndefined();
    expect(invalid.confirmOnQuit).toBeUndefined();
  });

  test("renameThreshold round-trips; out-of-range and non-integers are dropped", async () => {
    await saveConfig({ renameThreshold: 75 });
    expect((await loadConfig()).renameThreshold).toBe(75);
    // The bounds are inclusive (5..100).
    for (const ok of [5, 100]) {
      fs.writeFileSync(configPath(), JSON.stringify({ git: { renameSimilarityThreshold: ok } }));
      expect((await loadConfig()).renameThreshold).toBe(ok);
    }
    // Below the floor, above the ceiling, non-integer, and wrong type all drop.
    for (const bad of [4, 101, 50.5, "half", null]) {
      fs.writeFileSync(configPath(), JSON.stringify({ git: { renameSimilarityThreshold: bad } }));
      expect((await loadConfig()).renameThreshold).toBeUndefined();
    }
  });

  test("codeNav round-trips as a plain boolean; non-booleans load as undefined", async () => {
    await saveConfig({ codeNav: false });
    expect((await loadConfig()).codeNav).toBe(false);
    await saveConfig({ codeNav: true });
    expect((await loadConfig()).codeNav).toBe(true);
    for (const bad of ["off", 0, 1, null]) {
      fs.writeFileSync(configPath(), JSON.stringify({ codeNav: bad }));
      expect((await loadConfig()).codeNav).toBeUndefined();
    }
  });
});
