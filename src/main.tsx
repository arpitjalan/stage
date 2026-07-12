#!/usr/bin/env bun

import { createCliRenderer } from "@opentui/core";
import { createRoot } from "@opentui/react";
import {
  DEFAULT_DIFF_CONTEXT,
  DEFAULT_SCROLL_SPEED,
  DEFAULT_SIDEBAR_WIDTH,
  loadConfig,
} from "./core/config";
import { detectRepo } from "./core/repo";
import { App } from "./ui/App";
import { setKeyOverrides } from "./ui/keys";
import { availableThemeIds, resolveChunkTheme } from "./ui/theme";

function parseArgs(argv: string[]) {
  const args = { theme: undefined as string | undefined, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--theme" || arg === "-t") {
      args.theme = argv[index + 1];
      index += 1;
    } else if (arg === "--help" || arg === "-h") {
      args.help = true;
    }
  }
  return args;
}

const HELP_TEXT = `chunk — a lazygit-style git TUI with hunk's diff rendering

Usage:
  chunk [--theme <id>]

Options:
  --theme, -t <id>   Any hunkdiff theme id (default: github-dark-default)
  --help,  -h        Show this help

Themes include: ${availableThemeIds().slice(0, 6).join(", ")}, …
`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(HELP_TEXT);
    process.exit(0);
  }

  const repo = await detectRepo(process.cwd());
  if (!repo) {
    process.stderr.write("chunk: not a git repository (run inside a work tree)\n");
    process.exit(1);
  }

  const config = await loadConfig();
  const theme = resolveChunkTheme(args.theme ?? config.theme);

  // A silently misapplied keymap is worse than not starting: refuse to run
  // with a key config we don't understand (lazygit does the same).
  const keyErrors = setKeyOverrides(config.keys ?? {});
  if (keyErrors.length > 0) {
    process.stderr.write(
      `chunk: invalid "keys" in config.json\n${keyErrors.map((error) => `  - ${error}`).join("\n")}\n`,
    );
    process.exit(1);
  }

  const renderer = await createCliRenderer({
    useMouse: true,
    screenMode: "alternate-screen",
    useThread: false,
    exitOnCtrlC: false,
  });
  const root = createRoot(renderer);

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    root.unmount();
    renderer.destroy();
    process.exit(0);
  };

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, shutdown);
  }

  // A crashed render must never leave a zombie process holding the terminal in
  // raw mode with no working keybindings — tear down and surface the error.
  const crash = (error: unknown) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    try {
      root.unmount();
      renderer.destroy();
    } catch {
      // Already broken; exiting is all that matters now.
    }
    process.stderr.write(
      `chunk crashed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    );
    process.exit(1);
  };
  process.on("uncaughtException", crash);
  process.on("unhandledRejection", crash);

  root.render(
    <App
      repo={repo}
      theme={theme}
      initialDiffLayout={config.diffLayout ?? "auto"}
      initialWrap={config.wrap ?? true}
      initialSidebarWidth={config.sidebarWidth ?? DEFAULT_SIDEBAR_WIDTH}
      initialDiffContext={config.diffContext ?? DEFAULT_DIFF_CONTEXT}
      initialScrollSpeed={config.scrollSpeed ?? DEFAULT_SCROLL_SPEED}
      initialConfirmOnQuit={config.confirmOnQuit ?? false}
      initialTransparentBackground={config.transparentBackground ?? false}
      keyOverrides={(config.keys ?? {}) as Record<string, string>}
      onQuit={shutdown}
    />,
  );
}

await main().catch((error) => {
  process.stderr.write(`chunk: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
