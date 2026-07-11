import os from "node:os";
import path from "node:path";

/** User preferences from ~/.config/stage/config.json (all optional). */
export interface StageConfig {
  /** Any hunkdiff theme id, e.g. "github-dark-default", "catppuccin-mocha". */
  theme?: string;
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
    };
  } catch {
    return {};
  }
}
