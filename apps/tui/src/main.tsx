#!/usr/bin/env bun

import { createCliRenderer } from "@opentui/core";
import { createRoot } from "@opentui/react";
import {
  DEFAULT_AUTO_FETCH_INTERVAL,
  DEFAULT_DIFF_CONTEXT,
  DEFAULT_EXPANDED_PANEL_WEIGHT,
  DEFAULT_RENAME_THRESHOLD,
  DEFAULT_SCROLL_SPEED,
  DEFAULT_SIDEBAR_WIDTH,
  configPath,
  flushConfigWrites,
  loadConfig,
} from "./core/config";
import { clearInheritedGitLocation, runGit } from "./core/gitRunner";
import { importLazygitConfig, pendingLazygitImport } from "./importLazygit";
import { pendingNotesSince, pendingWelcome } from "./onboarding";
import { detectRepo } from "./core/repo";
import { saveState } from "./core/state";
import { detectHost } from "./host";
import { Session } from "./ui/Session";
import { overrideConflicts, setBindingAvailability, setKeyOverrides } from "./ui/keys";
import { compileCustomCommands } from "./ui/customCommands";
import { AUTO_THEME_ID, resolveThemeSelection } from "./ui/theme";
import { type CliArgs, CliError, HELP_TEXT, readArgs } from "./cli";
import { runUpdate } from "./update";
import { VERSION } from "./version";
// Inlined by the bundler, so the licences of everything the binary embeds
// travel INSIDE it. Nothing else reaches a `curl | sh` user — the installer
// downloads one executable and a checksum file, and neither LICENSE nor a
// release asset is among them.
import THIRD_PARTY_NOTICES from "../../../THIRD-PARTY-NOTICES.md" with { type: "text" };

/** One line from stdin (the pre-renderer world: no TUI, no raw mode yet).
 *  EOF (ctrl+d on an empty line emits `end`, not `data`) resolves "" so the
 *  prompt declines instead of hanging a process with no signal handlers yet. */
function readStdinLine(): Promise<string> {
  return new Promise((resolve) => {
    const finish = (chunk?: Buffer) => {
      process.stdin.pause();
      process.stdin.off("data", finish);
      process.stdin.off("end", finish);
      resolve(chunk ? chunk.toString("utf8") : "");
    };
    process.stdin.resume();
    process.stdin.on("data", finish);
    process.stdin.on("end", finish);
  });
}

async function main() {
  let args: CliArgs;
  try {
    args = readArgs(process.argv.slice(2));
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    process.stderr.write(`stage: ${error.message}\n`);
    process.exit(1);
  }
  if (args.version) {
    process.stdout.write(`stage ${VERSION}\n`);
    process.exit(0);
  }
  if (args.help) {
    process.stdout.write(HELP_TEXT);
    process.exit(0);
  }
  if (args.licenses) {
    process.stdout.write(`stage ${VERSION} — MIT.\n\n${THIRD_PARTY_NOTICES}`);
    process.exit(0);
  }
  // Never reaches repo detection: updating is not a repo operation, and a user
  // whose stage is too old to run is exactly who needs it.
  if (args.update) {
    process.exit(await runUpdate());
  }
  // Before any repo detection: importing a config is not a repo operation, so it
  // works from anywhere (a lazygit user's first run is likely outside one).
  if (args.import) {
    const report = await importLazygitConfig({ source: args.importFrom });
    // Running it by hand IS the answer to the first-run question.
    await saveState({ onboarded: true });
    if (!report.source) {
      process.stdout.write("stage: no lazygit config found — nothing to import\n");
      process.exit(0);
    }
    process.stdout.write(`stage: read ${report.source} (defaults from ${report.defaultsFrom})\n`);
    for (const line of report.imported) {
      process.stdout.write(`  ✓ ${line}\n`);
    }
    for (const line of report.skipped) {
      process.stdout.write(`  · ${line}\n`);
    }
    process.stdout.write(
      `${report.imported.length} imported, ${report.skipped.length} left alone → ${configPath()}\n`,
    );
    await flushConfigWrites();
    process.exit(0);
  }

  // Before ANY git runs: an inherited GIT_DIR/GIT_INDEX_FILE would point the
  // session's reads and writes at a repository other than the one cwd names.
  const clearedGitLocation = clearInheritedGitLocation();

  let repo = await detectRepo(process.cwd());
  if (!repo) {
    // The env-var bare-repo workflow (GIT_DIR=~/dot.git GIT_WORK_TREE=~) lands
    // here now that we ignore those: cwd is a directory the user believes IS a
    // work tree, so offering `git init` would create a .git that shadows their
    // real repo for every plain git command afterwards. Name what we ignored
    // and exit — the accepted cost is "stops working", not "eats your home".
    const ignored = clearedGitLocation.filter(
      (name) => name === "GIT_DIR" || name === "GIT_WORK_TREE",
    );
    // lazygit's notARepository prompt: offer to init, interactively only —
    // this runs BEFORE the renderer exists, so it is a plain stdin line read.
    // Non-TTY (scripts, pipes) keeps the hard exit.
    if (ignored.length === 0 && process.stdin.isTTY && process.stdout.isTTY) {
      process.stdout.write("stage: not a git repository — create one here? [y/N] ");
      const answer = await readStdinLine();
      // "y" or "yes" — the full word is what many people type at [y/N].
      if (["y", "yes"].includes(answer.trim().toLowerCase())) {
        // Plain `git init`: the user's init.defaultBranch preference applies.
        await runGit(["init"], { cwd: process.cwd() });
        repo = await detectRepo(process.cwd());
      }
    }
    if (!repo) {
      process.stderr.write(
        ignored.length > 0
          ? `stage: not a git repository (ignored inherited ${ignored.join(", ")} — run stage inside a work tree)\n`
          : "stage: not a git repository (run inside a work tree)\n",
      );
      process.exit(1);
    }
  }

  // First run: OFFER the lazygit import, never perform it unasked — a rewritten
  // keymap has no undo. App shows the prompt; either answer marks onboarding
  // done, so it is asked exactly once.
  const offerLazygitImport = await pendingLazygitImport();
  // Its own state key, so pendingLazygitImport marking `onboarded` above
  // cannot answer this one: both questions are asked on the same launch,
  // welcome first. Answered in the App, which is where the modals live.
  const showWelcome = await pendingWelcome();
  // The other branch of the same anchor: nothing shown yet -> welcome; shown
  // under an older build -> what changed since. Never both, and a state read,
  // so this costs no network before the first paint.
  const notesSince = await pendingNotesSince();

  const config = await loadConfig();

  // A silently misapplied keymap is worse than not starting: refuse to run
  // with a key config we don't understand (lazygit does the same).
  const keyErrors = setKeyOverrides(config.keys ?? {});
  // A COLLISION is fixable from inside the app — rebind the buried verb, or drop
  // the entry — so it boots (on defaults, which setKeyOverrides already restored)
  // and says so in a modal. A typo'd id or an unparseable key is not fixable by
  // pressing anything, so that stays the fatal exit it has always been.
  const conflicts = keyErrors.length > 0 ? overrideConflicts(config.keys ?? {}) : [];
  if (keyErrors.length > 0 && conflicts.length === 0) {
    process.stderr.write(
      `stage: invalid "keybinding" in config.json\n${keyErrors.map((error) => `  - ${error}`).join("\n")}\n`,
    );
    process.exit(1);
  }
  const overrideIds = new Set(Object.keys(config.keys ?? {}));
  const keyConflict = conflicts[0]
    ? {
        victim: conflicts[0].id,
        burier: conflicts[0].buriedBy,
        // Whichever side the CONFIG wrote is the entry that can be dropped.
        overrideId: overrideIds.has(conflicts[0].buriedBy)
          ? conflicts[0].buriedBy
          : conflicts[0].id,
      }
    : null;

  // What the environment cannot serve is not offered: with no agent host there
  // is no `s` in the review list, no hint for it, and no keys-tab row. Applied
  // AFTER the config overrides, which cannot resurrect it.
  setBindingAvailability(detectHost() ? [] : ["review.send"]);

  // Custom commands are additive (unlike the keymap): a bad one is skipped and
  // surfaced as a startup notice inside the app, not a fatal exit.
  const customCommands = compileCustomCommands(config.customCommands);
  const customNotice = customCommands.errors.length > 0 ? `✗ ${customCommands.errors[0]}` : null;

  const renderer = await createCliRenderer({
    useMouse: true,
    screenMode: "alternate-screen",
    useThread: false,
    exitOnCtrlC: false,
    // The app owns ALL focus (panel focus is state, inputs get `focused`).
    // Left on, a click would focus() the scrollbox under the cursor, whose
    // internal keypress listener then scrolls it on j/k/arrows FOREVER —
    // bypassing the keyboard dispatch and its modal gate entirely.
    autoFocus: false,
  });
  const root = createRoot(renderer);

  // Theme resolution needs the renderer: "auto" waits briefly for the
  // terminal's OSC 11 answer so the first paint is already the right mode
  // (the renderer's own query gives up at 250ms — waiting longer is
  // pointless). No answer = quiet dark fallback; a late answer still lands
  // through the App's theme_mode subscription.
  const themeSelection = args.theme ?? config.theme;
  const themeAuto = { light: config.themeLight, dark: config.themeDark };
  const themeMode = themeSelection === AUTO_THEME_ID ? await renderer.waitForThemeMode(300) : null;
  const theme = resolveThemeSelection(themeSelection, themeMode, themeAuto);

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
      `stage crashed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    );
    process.exit(1);
  };
  process.on("uncaughtException", crash);
  process.on("unhandledRejection", crash);

  root.render(
    <Session
      repo={repo}
      theme={theme}
      initialThemeSelection={themeSelection}
      initialThemeAuto={themeAuto}
      initialDiffLayout={config.diffLayout ?? "auto"}
      initialWrap={config.wrap ?? true}
      initialSidebarWidth={config.sidebarWidth ?? DEFAULT_SIDEBAR_WIDTH}
      initialSidebarSide={config.sidebarSide ?? "left"}
      initialExpandFocusedPanel={config.expandFocusedPanel ?? false}
      initialExpandedPanelWeight={config.expandedPanelWeight ?? DEFAULT_EXPANDED_PANEL_WEIGHT}
      initialScreenMode={config.screenMode ?? "normal"}
      initialDiffContext={config.diffContext ?? DEFAULT_DIFF_CONTEXT}
      initialRenameThreshold={config.renameThreshold ?? DEFAULT_RENAME_THRESHOLD}
      initialScrollSpeed={config.scrollSpeed ?? DEFAULT_SCROLL_SPEED}
      initialConfirmOnQuit={config.confirmOnQuit ?? false}
      initialTransparentBackground={config.transparentBackground ?? false}
      initialFileTree={config.fileTree ?? false}
      initialCommandLog={config.commandLog ?? false}
      initialCommitGraph={config.commitGraph ?? true}
      initialAutoFetch={config.autoFetch ?? true}
      initialDisableForcePushing={config.disableForcePushing ?? false}
      initialAutoFetchInterval={config.autoFetchInterval ?? DEFAULT_AUTO_FETCH_INTERVAL}
      initialUpdateCheck={config.updateCheck ?? true}
      initialPullMode={config.pullMode ?? "auto"}
      initialBranchSort={config.branchSort ?? "date"}
      initialRemoteBranchSort={config.remoteBranchSort ?? "date"}
      initialCodeNav={config.codeNav ?? true}
      initialWorktreeDefaultPath={config.worktreeDefaultPath}
      initialServices={config.services}
      initialExplorerIgnored={config.explorerIgnored ?? true}
      keyOverrides={(config.keys ?? {}) as Record<string, string>}
      initialCustomCommands={customCommands.commands}
      initialNotice={customNotice}
      initialKeyConflict={keyConflict}
      initialLazygitConfig={offerLazygitImport}
      initialNotesSince={notesSince ?? undefined}
      initialWelcome={showWelcome}
      onQuit={shutdown}
    />,
  );
}

await main().catch((error) => {
  process.stderr.write(`stage: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
