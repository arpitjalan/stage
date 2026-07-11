import os from "node:os";
import path from "node:path";

/** User preferences from ~/.config/stage/config.json (all optional). */
export interface StageConfig {
  /** Any hunkdiff theme id, e.g. "github-dark-default", "catppuccin-mocha". */
  theme?: string;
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
  return path.join(os.homedir(), ".config", "stage", "config.json");
}

/** Load the config file; malformed or missing files fall back to defaults. */
export async function loadConfig(): Promise<StageConfig> {
  try {
    const file = Bun.file(configPath());
    if (!(await file.exists())) {
      return {};
    }
    const parsed: unknown = await file.json();
    if (typeof parsed !== "object" || parsed === null) {
      return {};
    }
    const config = parsed as Record<string, unknown>;
    return {
      theme: typeof config.theme === "string" ? config.theme : undefined,
      keys: parseKeysSection(config.keys),
    };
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
