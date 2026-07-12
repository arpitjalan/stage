import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type DiffLayoutMode = "auto" | "split" | "stack";

/** User preferences from config.json (all optional). */
export interface StageConfig {
  /** Any hunkdiff theme id, e.g. "github-dark-default", "catppuccin-mocha". */
  theme?: string;
  /** Read-only diff layout; "auto" (default) picks split when the pane is wide. */
  diffLayout?: DiffLayoutMode;
  /** Wrap long lines (staging editor rows, commit bodies) instead of clipping. */
  wrap?: boolean;
  /**
   * Keybinding overrides: binding id → lazygit-style key notation, e.g.
   * {"files.stage": "x", "global.quit": "<c-q>", "files.stash": "<disabled>"}.
   * Values stay unvalidated here — setKeyOverrides owns ALL validation
   * (including value types), so a bad entry fails loudly at startup instead of
   * being silently dropped.
   */
  keys?: Record<string, unknown>;
}

export function configPath() {
  // XDG_CONFIG_HOME is the platform convention on Linux (and a clean override
  // everywhere); fall back to ~/.config.
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(base, "stage", "config.json");
}

export const DIFF_LAYOUTS: readonly DiffLayoutMode[] = ["auto", "split", "stack"];

/** Load the config file; malformed or missing files fall back to defaults. */
export async function loadConfig(): Promise<StageConfig> {
  const raw = await readRawConfig();
  return {
    theme: typeof raw.theme === "string" ? raw.theme : undefined,
    diffLayout: DIFF_LAYOUTS.includes(raw.diffLayout as DiffLayoutMode)
      ? (raw.diffLayout as DiffLayoutMode)
      : undefined,
    wrap: typeof raw.wrap === "boolean" ? raw.wrap : undefined,
    keys: parseKeysSection(raw.keys),
  };
}

// Saves are read-modify-write; rapid settings cycling fires them concurrently,
// so they chain like mutations.ts's enqueue — a stale read can never clobber a
// field another save just wrote.
let saveChain: Promise<unknown> = Promise.resolve();

/**
 * Merge updates into config.json, preserving keys this version doesn't know
 * about (forward compatibility) and creating the file/directory on first save.
 */
export function saveConfig(updates: Partial<Pick<StageConfig, "theme" | "diffLayout" | "wrap">>) {
  const next = saveChain.then(async () => {
    const raw = await readRawConfig();
    const merged = { ...raw, ...updates };
    const file = configPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    await Bun.write(file, `${JSON.stringify(merged, null, 2)}\n`);
  });
  // A failed save must not wedge every later one.
  saveChain = next.catch(() => {});
  return next;
}

async function readRawConfig(): Promise<Record<string, unknown>> {
  try {
    const file = Bun.file(configPath());
    if (!(await file.exists())) {
      return {};
    }
    const parsed: unknown = await file.json();
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    return parsed as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** Keep every entry untouched; setKeyOverrides validates ids, values, notation. */
function parseKeysSection(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const entries = Object.entries(value);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}
