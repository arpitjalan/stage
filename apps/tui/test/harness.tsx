/**
 * In-process TUI test harness: real git fixture repos + the real <App> rendered
 * through @opentui's test renderer (hunk's own testing approach). Keys go through
 * the actual parser/dispatch path; assertions read the actual character frame.
 */

import { testRender } from "@opentui/react/test-utils";

// The harness renders <Session> directly and NEVER runs main.tsx, so the
// availability pass that hides review.send off an agent host never fires and
// the binding is live in every TUI test. A press of `s` in the review list
// would then open the DEVELOPER's real HERDR_SOCKET_PATH or CMUX_SOCKET_PATH
// and submit a turn into their own agent. Disable EVERY host here, at module
// scope, before any <Session> renders.
//
// The one switch covers both hosts on purpose: a helper that opts back into one
// of them must delete this AND set the other host's own switch, or the send
// silently retargets whichever host is still live in the developer's terminal
// (see startAgentHost / startCmuxHost in test/review.test.tsx). src/host/*.test.ts
// never opt in at all — they construct their client against their own
// Bun.listen peer.
process.env["STAGE_NO_HOST"] = "1";
// Ordering in the send path is awaited, not timed: a live-host test asserts the
// two requests, and paying the real settle would only slow the suite.
process.env["STAGE_HOST_SUBMIT_SETTLE_MS"] = "0";
export {
  claimTempCacheHome,
  claimTempConfigHome,
  configHomeClaimed,
  createFixtureRepo,
  seedBareRemote,
  seedBasicRepo,
  seedCommit,
  seedMergeConflict,
  seedSshSigning,
  seedTag,
  type FixtureRepo,
} from "./fixtures";
import { claimTempConfigHome, configHomeClaimed, type FixtureRepo } from "./fixtures";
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
import {
  flushConfigWrites,
  type PullMode,
  type ScreenMode,
  type SidebarSide,
} from "../src/core/config";
import { detectRepo } from "../src/core/repo";
import { flushStateWrites } from "../src/core/state";
import type { UpdateAvailable } from "../src/updateCheck";
import { Session } from "../src/ui/Session";
import type { CompiledCommand } from "../src/ui/customCommands";
import { resolveThemeSelection } from "../src/ui/theme";

/**
 * The sidebar columns of `frame`. The panels' left-edge rule IS the sidebar's
 * width, so the slice calibrates itself — a column literal silently goes wrong
 * when a test resizes or the sidebar fraction changes.
 *
 * Reach for this on "did this row leave the PANEL?". A selected DIRECTORY makes
 * the main pane render that directory's aggregate, so a filename can sit on
 * screen legitimately while its tree row is gone — a whole-frame assertion
 * there passes only while the aggregate has yet to land.
 *
 * THROWS when the frame draws no rule (a screen mode that hands the main pane
 * the whole terminal). Returning empty columns instead would make every
 * `not.toContain` on the result pass vacuously — the same silent-green this
 * helper exists to remove.
 */
export function sidebarOf(frame: string, side: SidebarSide = sidebarSideOf(frame)): string {
  const lines = frame.split("\n");
  const frameWidth = Math.max(...lines.map((line) => line.length));
  // A rule spanning the WHOLE frame is a horizontal strip separator (the
  // command log), never a pane edge — measuring off one hands back every
  // column, which is the vacuous pass this helper exists to remove.
  // The rule the sidebar owns is the one anchored to ITS edge of the frame:
  // the main pane draws one too, and on a right-side sidebar that one leads
  // the line. Both directions calibrate off the widest such rule.
  if (side === "right") {
    let start = Number.POSITIVE_INFINITY;
    for (const line of lines) {
      const rule = /─+ ?$/.exec(line);
      if (rule && rule.index > 0) {
        start = Math.min(start, rule.index);
      }
    }
    if (!Number.isFinite(start)) {
      throw new Error(`sidebarOf: no sidebar rule on this frame:\n${frame}`);
    }
    return lines.map((line) => line.slice(start)).join("\n");
  }
  let width = 0;
  for (const line of lines) {
    const rule = /^ ?─+/.exec(line);
    if (rule && rule[0].length < frameWidth) {
      width = Math.max(width, rule[0].length);
    }
  }
  if (width === 0) {
    throw new Error(`sidebarOf: no sidebar rule on this frame:\n${frame}`);
  }
  return lines.map((line) => line.slice(0, width)).join("\n");
}

/**
 * Which side THIS frame draws the sidebar on. The first row is the main pane's
 * top border (the sidebar opens with its window tabs, not a rule), so the
 * sidebar owns the opposite edge.
 *
 * Read off the frame rather than remembered from launch: the side is a live
 * setting, and a stale answer slices the MAIN pane's columns — every
 * `not.toContain` on it then passes for the wrong reason.
 */
export function sidebarSideOf(frame: string): SidebarSide {
  const first = frame.split("\n")[0] ?? "";
  if (/^ ?─/.test(first)) return "right";
  if (/─ ?$/.test(first)) return "left";
  throw new Error(`sidebarOf: no main-pane border on this frame:\n${frame}`);
}

export interface AppHarness {
  setup: Awaited<ReturnType<typeof testRender>>;
  repo: FixtureRepo;
  /** Current screen as plain text. */
  screen: () => string;
  /** The current screen's sidebar columns — see {@link sidebarOf}. */
  sidebar: () => string;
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
  /** Press, render, then release — see the implementation. Use this whenever
   *  the press itself can move what the release lands on. */
  slowClick: (x: number, y: number) => Promise<void>;
  slowClickText: (needle: string, offset?: { dx?: number; dy?: number }) => Promise<void>;
  /** Press at one cell, move across in steps, release at the other — the real
   *  event shape a divider drag or a selection sweep produces. */
  drag: (from: { x: number; y: number }, to: { x: number; y: number }) => Promise<void>;
  /** Mouse wheel over a cell. */
  scroll: (x: number, y: number, direction: "up" | "down") => Promise<void>;
  /** Resize the terminal — the auto diff layout resolves off the pane width,
   *  so modes that depend on it must be driven across the threshold. */
  resize: (width: number, height?: number) => Promise<void>;
  /** Wait until the frame contains `needle` (throws after maxPasses). */
  waitForText: (needle: string, maxPasses?: number) => Promise<string>;
  /** Wait until the frame no longer contains `needle`. */
  waitForGone: (needle: string, maxPasses?: number) => Promise<string>;
  /**
   * Wait until an ARBITRARY predicate holds, for state the char frame cannot
   * express — a coloured span, a git read, a count. Same polling, scaling and
   * abandonment rules as waitForText; `label` names it in the timeout.
   *
   * Use this instead of asserting straight after `press`/`click` whenever the
   * effect is not painted in the same tick: a scroll, a jump, or anything that
   * lands through an effect. A bare read there passes or fails on timing.
   */
  waitUntil: (predicate: () => boolean, label: string, maxPasses?: number) => Promise<void>;
  /**
   * Press a key until `predicate` holds. ONLY for IDEMPOTENT keys — an
   * absolute jump (`>`, `<`), a toggle you are driving to a known state —
   * never for a stepper, which would over-shoot on the retry.
   *
   * Exists because a keypress issued while the main pane is still laying out
   * its body can be swallowed: the scroll resolves against a height that is
   * not final yet and moves nowhere. Waiting cannot fix that — the key is
   * simply gone — so the press has to be repeated.
   */
  pressUntil: (
    key: string,
    predicate: () => boolean,
    label: string,
    maxPresses?: number,
  ) => Promise<void>;
  quitCalled: () => boolean;
  dispose: () => Promise<void>;
}

// ── the cascade kill-switch ───────────────────────────────────────────────────
//
// bun cannot cancel a promise: a test killed at its timeout ABANDONS its
// wait loop mid-act, but the loop keeps polling (concurrent act() calls =
// React's "overlapping act()" corruption, starving the NEXT tests' renders)
// and its eventual throw lands as an unhandled rejection bun pins on
// whichever test runs ~8s later. One bad ending cascaded into 63 bystander
// failures this way (2026-07-20). Two mechanisms close it:
// - every act() in the harness chains through one serializer, so an
//   abandoned act delays the next act by milliseconds instead of
//   overlapping it (destroy's internal sync-act unmount included);
// - dispose() flips the harness's `disposed` flag first, which the wait
//   loops check each pass — an abandoned loop exits quietly at its next
//   tick instead of polling a dead renderer and throwing into the void.
let actChain: Promise<void> = Promise.resolve();
function runAct(body: () => Promise<void> | void): Promise<void> {
  const next = actChain.then(() =>
    act(async () => {
      await body();
    }),
  );
  // The chain must survive a rejected link or every later act inherits it.
  actChain = next.then(
    () => {},
    () => {},
  );
  return next;
}

// The per-launch XDG sandbox, REFERENCE-COUNTED. Mounting <Session> records the
// open repo into state.json, so without a sandbox every TUI test would write
// temp fixture paths into the developer's real ~/.config. Two live harnesses
// share one dir, and only the LAST dispose unpins it — a bare "is a claim live"
// check would let the first dispose restore the real ~/.config and rm -rf the
// dir the second is still writing into. Skipped entirely when the TEST claimed
// its own sandbox: its assertions read that dir.
let harnessConfigHome: { release: () => void; refs: number } | null = null;
function claimHarnessConfigHome(): (() => void) | null {
  if (harnessConfigHome === null) {
    if (configHomeClaimed()) {
      return null;
    }
    harnessConfigHome = { release: claimTempConfigHome("stage-harness-"), refs: 0 };
  }
  const owned = harnessConfigHome;
  owned.refs += 1;
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    owned.refs -= 1;
    if (owned.refs === 0) {
      owned.release();
      if (harnessConfigHome === owned) {
        harnessConfigHome = null;
      }
    }
  };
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
    /** A boot-time keybinding collision, as main.tsx would hand one over. */
    keyConflict?: { victim: string; burier: string; overrideId: string };
    /** A lazygit config to offer importing on this launch (first run). */
    lazygitConfig?: string;
    /** Show the first-run welcome, as main.tsx would on a fresh state file.
     *  Defaults OFF so every other test still boots straight into the app. */
    welcome?: boolean;
    /** The version this user was last told about, as main.tsx hands it over
     *  when this build is newer — the "what changed" branch. */
    notesSince?: string;
    /** Graph lanes in the commits panel (config commitGraph; default on). */
    commitGraph?: boolean;
    /** Background auto-fetch (config autoFetch; ships default-on, but the
     *  harness defaults it OFF — a hermetic test must not fire wall-clock
     *  network-ish spawns unless it is the thing under test). */
    autoFetch?: boolean;
    disableForcePushing?: boolean;
    /** Seconds between background fetches (config autoFetchInterval). */
    autoFetchInterval?: number;
    /** Launch-time release check. Like autoFetch this ships default-on and the
     *  harness defaults it OFF: the real checker reaches github.com and writes
     *  a state file in the user's config dir. Pass `checkUpdate` with it. */
    updateCheck?: boolean;
    /** Stubbed checker — the seam that keeps the notice testable offline. */
    checkUpdate?: () => Promise<UpdateAvailable | null>;
    /** How pull integrates upstream work (config pullMode; default auto). */
    pullMode?: PullMode;
    /** Screen mode to boot in (config screenMode; default normal). */
    screenMode?: ScreenMode;
    /** Which side the sidebar sits on (config sidebarSide; default left). */
    sidebarSide?: SidebarSide;
    /** Grow the focused panel's share of the sidebar (config
     *  expandFocusedPanel; ships default-off, like the app). */
    expandFocusedPanel?: boolean;
    /** The multiplier that growth applies (config expandedPanelWeight). */
    expandedPanelWeight?: number;
  } = {},
): Promise<AppHarness> {
  const initialCwd = process.cwd();
  const releaseConfigHome = claimHarnessConfigHome();
  let quit = false;
  let disposed = false;
  let setup!: Awaited<ReturnType<typeof testRender>>;
  // Everything up to a LIVE harness runs under the claim: a throw here (a bad
  // fixture, a render failure) must not leak it, or every later launch in the
  // shard silently shares one sandbox with no owner left to release it.
  try {
    const info = await detectRepo(repo.root);
    if (!info) {
      throw new Error("fixture repo not detected");
    }
    // The command log is module-global (one process = one session in prod);
    // each launched App is a fresh session, so earlier tests' entries must not
    // bleed into this one's strip.
    clearCmdlogEntries();
    await runAct(async () => {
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
          initialKeyConflict={options.keyConflict ?? null}
          initialLazygitConfig={options.lazygitConfig ?? null}
          initialNotesSince={options.notesSince}
          initialWelcome={options.welcome ?? false}
          initialCommitGraph={options.commitGraph}
          initialAutoFetch={options.autoFetch ?? false}
          initialDisableForcePushing={options.disableForcePushing ?? false}
          initialAutoFetchInterval={options.autoFetchInterval}
          initialUpdateCheck={options.updateCheck ?? false}
          checkUpdate={options.checkUpdate}
          initialPullMode={options.pullMode}
          initialScreenMode={options.screenMode}
          initialSidebarSide={options.sidebarSide}
          initialExpandFocusedPanel={options.expandFocusedPanel}
          initialExpandedPanelWeight={options.expandedPanelWeight}
          onQuit={() => (quit = true)}
        />,
        { width: options.width ?? 120, height: options.height ?? 34 },
      );
    });
  } catch (error) {
    releaseConfigHome?.();
    throw error;
  }

  const settle = async (sleepMs = 0) => {
    if (disposed) {
      return;
    }
    await runAct(async () => {
      if (disposed) {
        return;
      }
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
      if (disposed) {
        // Only an ABANDONED loop can observe this (dispose runs in
        // afterEach, after the test body settled or was killed): exit
        // quietly — nobody reads the result, and throwing here would
        // surface as an unhandled rejection inside an unrelated test.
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
    await runAct(async () => {
      await setup.mockMouse.click(x, y);
    });
    await settle();
  };

  /** Press, let the app re-render, then release — `click` sends both inside one
   *  act(), so a layout that reacts to the PRESS never reaches the screen and a
   *  release landing on the moved renderable cannot be reproduced. */
  const slowClick = async (x: number, y: number) => {
    await runAct(async () => {
      await setup.mockMouse.pressDown(x, y);
    });
    await settle();
    await runAct(async () => {
      await setup.mockMouse.release(x, y);
    });
    await settle();
  };

  return {
    setup,
    repo,
    screen: () => setup.captureCharFrame(),
    // The side is read off the CURRENT frame, not the launch option: a test may
    // move the sidebar at runtime, and slicing the stale side would hand back
    // the main pane's columns.
    sidebar: () => sidebarOf(setup.captureCharFrame()),
    press: async (key, modifiers) => {
      await runAct(() => {
        setup.mockInput.pressKey(key, modifiers);
      });
      await settle();
    },
    locateText,
    click,
    slowClick,
    slowClickText: async (needle: string, offset?: { dx?: number; dy?: number }) => {
      const at = locateText(needle);
      await slowClick(at.x + (offset?.dx ?? 0), at.y + (offset?.dy ?? 0));
    },
    clickText: async (needle, offset) => {
      const at = locateText(needle);
      await click(at.x + (offset?.dx ?? 0), at.y + (offset?.dy ?? 0));
    },
    drag: async (from, to) => {
      await runAct(async () => {
        await setup.mockMouse.drag(from.x, from.y, to.x, to.y);
      });
      await settle();
    },
    scroll: async (x, y, direction) => {
      await runAct(async () => {
        await setup.mockMouse.scroll(x, y, direction);
      });
      await settle();
    },
    type: async (text) => {
      await runAct(async () => {
        await setup.mockInput.typeText(text);
      });
      await settle();
    },
    resize: async (width, height = options.height ?? 34) => {
      await runAct(async () => {
        setup.resize(width, height);
      });
      await settle();
    },
    waitForText: (needle, attempts = 60) =>
      waitPredicate((frame) => frame.includes(needle), `text: ${needle}`, attempts),
    waitForGone: (needle, attempts = 60) =>
      waitPredicate((frame) => !frame.includes(needle), `gone: ${needle}`, attempts),
    pressUntil: async (key, predicate, label, maxPresses = 10) => {
      for (let attempt = 0; attempt < maxPresses; attempt += 1) {
        if (predicate()) {
          return;
        }
        await runAct(() => {
          setup.mockInput.pressKey(key);
        });
        // One settle between tries: the effect the press schedules lands on a
        // later tick, and re-pressing before it does would spin needlessly.
        await settle(30);
      }
      if (!predicate()) {
        throw new Error(
          `pressUntil(${key}, ${label}) gave up after ${maxPresses}; last frame:\n${setup.captureCharFrame()}`,
        );
      }
    },
    waitUntil: async (predicate, label, attempts = 60) => {
      // Deliberately re-evaluates the CALLER's predicate rather than a frame
      // string: span colours and app state are invisible to captureCharFrame.
      await waitPredicate(() => predicate(), `until: ${label}`, attempts);
    },
    quitCalled: () => quit,
    dispose: async () => {
      // Flag first: an abandoned wait loop exits at its next pass instead
      // of polling a renderer we are about to destroy.
      disposed = true;
      // Ride the serializer behind any in-flight act (a killed test's last
      // settle), bounded so a truly wedged act cannot wedge teardown; the
      // destroy goes through runAct too because its onDestroy unmounts
      // inside its own SYNC act, which must not overlap an async one.
      await Promise.race([actChain, Bun.sleep(2000)]);
      await runAct(() => {
        setup.renderer.destroy();
      }).catch(() => {});
      // One macrotask drain: unmount cleanups set their cancelled flags and
      // in-flight closures pass their checks BEFORE the repo dir vanishes —
      // a git spawn into a deleted cwd is an unhandled ENOENT pinned on an
      // unrelated test.
      await Bun.sleep(0);
      // A worktree-switch flow chdirs the TEST process (Session.switchRepo);
      // restore BEFORE the rm below so the process never sits in a deleted
      // directory, and later tests never inherit the switched cwd.
      process.chdir(initialCwd);
      // Drain the state AND config writes BEFORE the sandbox goes away: a
      // straggler would land in the next test's dir, or — worse for config,
      // whose save is a read-modify-write — REPLACE the developer's real
      // ~/.config/stage/config.json with the merge of an empty sandbox read.
      await flushStateWrites();
      await flushConfigWrites().catch(() => {});
      releaseConfigHome?.();
      repo.dispose();
    },
  };
}

/** Upper bound on presses for gotoOption — larger than the options tab. */
const OPTIONS_ROW_MAX = 40;

/**
 * Walk the settings options cursor onto the row with this label. Hard-coded
 * `j` counts used to stand in for the row ORDER, so regrouping the tab
 * silently moved every caller onto a different setting — and a test that
 * toggles the wrong row still passes when both settings are booleans. Find the
 * row instead.
 */
export async function gotoOption(h: AppHarness, label: string): Promise<void> {
  for (let step = 0; step <= OPTIONS_ROW_MAX; step += 1) {
    if (h.screen().includes(`▌ ${label}`)) {
      return;
    }
    await h.press("j");
  }
  throw new Error(`the options cursor never reached "${label}"`);
}
