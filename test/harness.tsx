/**
 * In-process TUI test harness: real git fixture repos + the real <App> rendered
 * through @opentui's test renderer (hunk's own testing approach). Keys go through
 * the actual parser/dispatch path; assertions read the actual character frame.
 */

import { testRender } from "@opentui/react/test-utils";
export {
  claimTempConfigHome,
  createFixtureRepo,
  seedBareRemote,
  seedBasicRepo,
  seedCommit,
  seedMergeConflict,
  seedTag,
  type FixtureRepo,
} from "./fixtures";
import { type FixtureRepo } from "./fixtures";
import { act } from "react";

// The real fs watcher and git loaders legitimately update state between act()
// windows; React's act warning for those is noise, not a defect signal here.
const originalConsoleError = console.error.bind(console);
console.error = (...args: unknown[]) => {
  if (typeof args[0] === "string" && args[0].includes("not wrapped in act")) {
    return;
  }
  originalConsoleError(...args);
};
import { clearEntries as clearCmdlogEntries } from "../src/core/cmdlog";
import type { PullMode } from "../src/core/config";
import { detectRepo } from "../src/core/repo";
import { Session } from "../src/ui/Session";
import type { CompiledCommand } from "../src/ui/customCommands";
import { resolveThemeSelection } from "../src/ui/theme";

export interface AppHarness {
  setup: Awaited<ReturnType<typeof testRender>>;
  repo: FixtureRepo;
  /** Current screen as plain text. */
  screen: () => string;
  press: (key: string, modifiers?: { shift?: boolean; ctrl?: boolean }) => Promise<void>;
  type: (text: string) => Promise<void>;
  /** 0-based cell of the first occurrence of `needle` on the current frame
   *  (throws with the frame when absent) — tests click content, not
   *  hand-counted coordinates. */
  locateText: (needle: string) => { x: number; y: number };
  /** Left-click a cell (0-based column/row). */
  click: (x: number, y: number) => Promise<void>;
  /** Left-click `needle`'s first cell, offset by dx/dy cells. */
  clickText: (needle: string, offset?: { dx?: number; dy?: number }) => Promise<void>;
  /** Mouse wheel over a cell. */
  scroll: (x: number, y: number, direction: "up" | "down") => Promise<void>;
  /** Wait until the frame contains `needle` (throws after maxPasses). */
  waitForText: (needle: string, maxPasses?: number) => Promise<string>;
  /** Wait until the frame no longer contains `needle`. */
  waitForGone: (needle: string, maxPasses?: number) => Promise<string>;
  quitCalled: () => boolean;
  dispose: () => void;
}

/** Render the real App against a fixture repo inside the test renderer. */
export async function launchApp(
  repo: FixtureRepo,
  options: {
    width?: number;
    height?: number;
    keyOverrides?: Record<string, string>;
    /** Compiled custom commands (compileCustomCommands output). */
    customCommands?: CompiledCommand[];
    /** Startup theme selection ("auto" or a theme id); default github-dark-default. */
    themeSelection?: string;
    /** Show the command-log strip at startup (config commandLog: true). */
    commandLog?: boolean;
    /** Graph lanes in the commits panel (config commitGraph; default on). */
    commitGraph?: boolean;
    /** Background auto-fetch (config autoFetch; ships default-on, but the
     *  harness defaults it OFF — a hermetic test must not fire wall-clock
     *  network-ish spawns unless it is the thing under test). */
    autoFetch?: boolean;
    /** Seconds between background fetches (config autoFetchInterval). */
    autoFetchInterval?: number;
    /** How pull integrates upstream work (config pullMode; default auto). */
    pullMode?: PullMode;
  } = {},
): Promise<AppHarness> {
  const initialCwd = process.cwd();
  const info = await detectRepo(repo.root);
  if (!info) {
    throw new Error("fixture repo not detected");
  }
  // The command log is module-global (one process = one session in prod);
  // each launched App is a fresh session, so earlier tests' entries must not
  // bleed into this one's strip.
  clearCmdlogEntries();
  let quit = false;
  let setup!: Awaited<ReturnType<typeof testRender>>;
  await act(async () => {
    setup = await testRender(
      <Session
        repo={info}
        // Startup resolution mirrors main.tsx: the test renderer never answers
        // OSC 11, so "auto" starts as the quiet dark fallback.
        theme={resolveThemeSelection(options.themeSelection ?? "github-dark-default", null)}
        initialThemeSelection={options.themeSelection}
        keyOverrides={options.keyOverrides}
        initialCustomCommands={options.customCommands}
        initialCommandLog={options.commandLog}
        initialCommitGraph={options.commitGraph}
        initialAutoFetch={options.autoFetch ?? false}
        initialAutoFetchInterval={options.autoFetchInterval}
        initialPullMode={options.pullMode}
        onQuit={() => (quit = true)}
      />,
      { width: options.width ?? 120, height: options.height ?? 34 },
    );
  });

  const settle = async (sleepMs = 0) => {
    await act(async () => {
      await Bun.sleep(sleepMs);
      await setup.renderOnce();
      await Bun.sleep(0);
      await setup.renderOnce();
    });
  };

  // Wait budgets are ATTEMPT counts, not wall-clock: under CPU contention
  // (scripts/test-parallel.sh runs shards concurrently and sets the scale)
  // each poll takes longer but so does the git work being awaited, so the
  // attempts exhaust before the load lands. Scaling attempts costs green
  // tests nothing — they stop polling the moment the predicate matches.
  const WAIT_SCALE = Math.max(1, Number(process.env["STAGE_TEST_WAIT_SCALE"] ?? "1") || 1);

  // Poll frames until the predicate matches; async git loads repaint gradually.
  const waitPredicate = async (
    predicate: (frame: string) => boolean,
    label: string,
    attempts: number,
  ) => {
    let frame = setup.captureCharFrame();
    for (let attempt = 0; attempt < attempts * WAIT_SCALE; attempt += 1) {
      if (predicate(frame)) {
        return frame;
      }
      await settle(30);
      frame = setup.captureCharFrame();
    }
    throw new Error(`waitFor(${label}) timed out; last frame:\n${frame}`);
  };

  const locateText = (needle: string) => {
    const lines = setup.captureCharFrame().split("\n");
    for (let y = 0; y < lines.length; y += 1) {
      const x = lines[y]!.indexOf(needle);
      if (x >= 0) {
        return { x, y };
      }
    }
    throw new Error(`locateText(${needle}) not on screen; frame:\n${lines.join("\n")}`);
  };

  const click = async (x: number, y: number) => {
    await act(async () => {
      await setup.mockMouse.click(x, y);
    });
    await settle();
  };

  return {
    setup,
    repo,
    screen: () => setup.captureCharFrame(),
    press: async (key, modifiers) => {
      await act(async () => {
        setup.mockInput.pressKey(key, modifiers);
      });
      await settle();
    },
    locateText,
    click,
    clickText: async (needle, offset) => {
      const at = locateText(needle);
      await click(at.x + (offset?.dx ?? 0), at.y + (offset?.dy ?? 0));
    },
    scroll: async (x, y, direction) => {
      await act(async () => {
        await setup.mockMouse.scroll(x, y, direction);
      });
      await settle();
    },
    type: async (text) => {
      await act(async () => {
        await setup.mockInput.typeText(text);
      });
      await settle();
    },
    waitForText: (needle, attempts = 60) =>
      waitPredicate((frame) => frame.includes(needle), `text: ${needle}`, attempts),
    waitForGone: (needle, attempts = 60) =>
      waitPredicate((frame) => !frame.includes(needle), `gone: ${needle}`, attempts),
    quitCalled: () => quit,
    dispose: () => {
      setup.renderer.destroy();
      // A worktree-switch flow chdirs the TEST process (Session.switchRepo);
      // restore BEFORE the rm below so the process never sits in a deleted
      // directory, and later tests never inherit the switched cwd.
      process.chdir(initialCwd);
      repo.dispose();
    },
  };
}
