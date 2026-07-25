import { afterEach, beforeEach, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  editFileAndWaitCommand,
  editFileAtLineCommand,
  editFileCommand,
  guessEditorCommand,
  openFileCommand,
} from "./editor";

let root: string;
const git = (args: string) => execSync(`git ${args}`, { cwd: root, encoding: "utf8" });

const ENV_KEYS = ["GIT_EDITOR", "VISUAL", "EDITOR"] as const;
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "stage-editor-test-"));
  git("init -q -b main");
  git("config user.email t@t");
  git("config user.name t");
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) {
    delete process.env[key];
  }
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = savedEnv[key];
    }
  }
});

test("guess order: core.editor beats GIT_EDITOR beats VISUAL beats EDITOR beats vi", async () => {
  expect(await guessEditorCommand(root)).toBe("vi");
  process.env.EDITOR = "nano";
  expect(await guessEditorCommand(root)).toBe("nano");
  process.env.VISUAL = "emacs";
  expect(await guessEditorCommand(root)).toBe("emacs");
  process.env.GIT_EDITOR = "micro";
  expect(await guessEditorCommand(root)).toBe("micro");
  git("config core.editor nvim");
  expect(await guessEditorCommand(root)).toBe("nvim");
});

test("terminal presets: lazygit's standard +line shape, suspending", async () => {
  expect(editFileCommand("vim", "src/app.ts")).toEqual({
    command: "vim -- 'src/app.ts'",
    suspend: true,
  });
  expect(editFileAtLineCommand("vim", "has space.ts", 42)).toEqual({
    command: "vim +42 -- 'has space.ts'",
    suspend: true,
  });
  // Preset lookup sees through an absolute path.
  expect(editFileAtLineCommand("/usr/bin/nano", "f.ts", 3).command).toBe("nano +3 -- 'f.ts'");
});

test("GUI presets: lazygit's exact templates, non-suspending, --wait only when waiting", () => {
  expect(editFileAtLineCommand("code", "a b.ts", 7)).toEqual({
    command: "code --reuse-window --goto -- 'a b.ts:7'",
    suspend: false,
  });
  expect(editFileAndWaitCommand("code", "conf.json")).toBe(
    "code --reuse-window --goto --wait -- 'conf.json:1'",
  );
  expect(editFileAndWaitCommand("subl", "conf.json")).toBe("subl --wait -- 'conf.json:1'");
});

test("an unknown editor keeps the user's FULL command line (never lazygit's silent vim)", () => {
  const cmd = editFileAtLineCommand("vim -u myrc", "f.ts", 9);
  expect(cmd.command).toBe("vim -u myrc +9 -- 'f.ts'");
  expect(cmd.suspend).toBe(true);
  expect(editFileAndWaitCommand("my-editor", "conf.json")).toBe("my-editor +1 -- 'conf.json'");
});

test("the OS opener quotes and never suspends", () => {
  const command = openFileCommand("with space.txt");
  expect(command).toContain("'with space.txt'");
  expect(command.startsWith(process.platform === "darwin" ? "open" : "xdg-open")).toBe(true);
});
