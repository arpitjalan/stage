/**
 * Flow recordings: what to drive, and what to say while driving it.
 *
 * The unit is a BEAT — one key press and the label explaining it. The keycaps
 * shown on screen are DERIVED from the key that was sent (see keycaps.ts), so
 * the overlay cannot advertise a key the recording never pressed; the label
 * says only what the key is for.
 *
 * Labels are read at video width, so keep them to a few words.
 */

import type { StageConfig } from "../../../tui/src/core/config";
import { seedCodeNavFixture, seedConflictFixture, seedFixture } from "../mockups/fixture";

export type Beat = {
  /** Key atoms in termctrl notation: "text:v", "down", "enter", "escape". */
  keys: string[];
  /**
   * What this key is FOR. Its presence also cuts a clip: a beat with a label
   * opens one, and unlabelled beats after it play inside it.
   */
  label?: string;
  /** Visible text that must appear before moving on. */
  waitFor?: string;
  /** Extra settle time where there is no predictable text to wait on. */
  settleMs?: number;
  /** Hold the last frame of this beat, for a result worth reading. */
  holdMs?: number;
};

export type Flow = {
  id: string;
  cols: number;
  rows: number;
  config: Partial<Omit<StageConfig, "keys">>;
  /**
   * Playback rate for every clip — a MULTIPLIER, so lower is slower (measured:
   * 0.5 turned a 1.25s clip into 2.45s). Defaults to SLOW below; a flow only
   * sets this when its own pace differs.
   */
  speed?: number;
  /** Driven before the first clip — no keycaps, no cuts. */
  setup?: Beat[];
  beats: Beat[];
  /** Language-server ids to pre-trust, so a code-nav flow records the jump
   *  rather than the one-time "runs repository code" prompt. */
  trustServers?: string[];
  /**
   * Record INSIDE a herdr session instead of running stage alone.
   *
   * stage only offers the review hand-off when it detects a host, so the loop
   * cannot be recorded without one. The session is created for the recording
   * and deleted afterwards — never the operator's own session, which is where
   * a sent review would otherwise land.
   */
  host?: { session: string; agent: string };
  /** Builds the repository this flow records in. Defaults to the demo repo the
   *  stills use; a conflict flow needs a different one, because a merge needs a
   *  clean tree and that fixture ends dirty on purpose. */
  seed?: (root: string) => Promise<string>;
  /**
   * Terminal rows the keycap strip must clear at the bottom. Default 1 — the
   * footer. Raise it when the flow's ANSWER renders down there: LSP hover and
   * definition results land in the info strip above the footer, and a strip
   * covering them turns the payoff into a blank wait.
   */
  overlayClearRows?: number;
  note: string;
};

/**
 * Half rate. A flow moves at the speed the driver typed it, which is faster
 * than anyone can read an unfamiliar interface — the keycap has to be seen, the
 * eye has to find what moved, and only then does the frame mean anything.
 */
export const SLOW = 0.5;

/** The landing mockups' preferences, so a flow looks like the stills beside it. */
const FLOW_CONFIG = {
  fileTree: false,
  diffLayout: "split",
  autoFetch: false,
  confirmOnQuit: false,
} satisfies Partial<Omit<StageConfig, "keys">>;

/**
 * One key per beat. Keys batched into a single send arrive faster than the app
 * re-lays its rows and the extras are dropped — in a still that shows the wrong
 * state, in a video it also desynchronises every keycap after it.
 */
const step = (key: string, label?: string, extra: Partial<Beat> = {}): Beat => ({
  keys: [key],
  ...(label ? { label } : {}),
  settleMs: 260,
  ...extra,
});

export const FLOWS: Flow[] = [
  // Staging is THREE flows, not one, because the page explains three
  // granularities in three sections and a reader who already stages files
  // should not scrub a long clip to reach the hunk key. Each clip is short
  // enough to read as a demonstration when it loops.
  //
  // Each flow re-seeds its own fixture, so they do not have to agree about
  // what the previous one staged.
  {
    id: "staging-file",
    cols: 100,
    rows: 28,
    config: FLOW_CONFIG,
    beats: [
      // termctrl has no `space` atom — a literal space goes through `text:`.
      step("text: ", "stage the whole file", { settleMs: 700, holdMs: 1800 }),
      step("text: ", "press it again to unstage", { settleMs: 700, holdMs: 1800 }),
    ],
    note: "Whole-file staging from the files panel, and the same key to undo it.",
  },
  {
    id: "staging-hunk",
    cols: 100,
    rows: 28,
    config: FLOW_CONFIG,
    setup: [
      // The clip opens with the editor already up, so the prose above it has to
      // say where we are — the setup is not on camera.
      { keys: ["enter"], waitFor: "Staging:", settleMs: 900 },
    ],
    beats: [
      step("text:a", "select the hunk under the cursor", { settleMs: 700 }),
      step("text: ", "stage just that hunk", { settleMs: 700, holdMs: 2000 }),
    ],
    note: "Hunk staging inside the staging editor.",
  },
  {
    id: "staging-line",
    cols: 100,
    rows: 28,
    config: FLOW_CONFIG,
    setup: [
      { keys: ["enter"], waitFor: "Staging:", settleMs: 900 },
      // Five rows down is the first added line of the first hunk. Measured, not
      // reasoned about: a selection that covers only context rows is refused
      // with "no changed lines selected".
      ...Array.from({ length: 5 }, () => ({ keys: ["text:j"], settleMs: 220 })),
    ],
    beats: [
      step("text:v", "start a selection", { settleMs: 600 }),
      step("text:j", "extend it over the lines you accept", { settleMs: 300 }),
      step("text:j"),
      step("text:j", undefined, { settleMs: 400 }),
      step("text: ", "stage only those lines", { settleMs: 700, holdMs: 2200 }),
    ],
    note: "Line-level staging: v to select, space to apply.",
  },
  {
    id: "codenav",
    // Wider than the other flows: a jump is only legible if the destination's
    // surrounding code is on screen, and wrap off (below) clips rather than
    // reflows, so the pane has to be wide enough to hold a signature.
    cols: 110,
    rows: 28,
    // wrap defaults to true (main.tsx); in a read view that breaks every import
    // across two rows and the jump looks like a scroll.
    config: { ...FLOW_CONFIG, wrap: false },
    trustServers: ["typescript"],
    // The hover's ANSWER renders in the info strip above the footer, and here
    // that is a signature plus three lines of doc — measured at five rows. Two
    // (the old value, for a one-line hover) put the keycap pill straight over
    // the signature, which is the one line the beat exists to show.
    overlayClearRows: 6,
    // Its own repository. The shared fixture's destination files are one-line
    // stubs (see seedCodeNavFixture), so a jump there lands on an empty pane.
    seed: seedCodeNavFixture,
    setup: [
      { keys: ["text:E"], waitFor: "git panels", settleMs: 400 },
      { keys: ["text:/"], waitFor: "esc clear", settleMs: 300 },
      { keys: ["text:reportts"], waitFor: "report.ts", settleMs: 400 },
      // TWO enters, and they do different things: the first applies the filter,
      // the second focuses the main pane. Without the second, the file is on
      // screen but the EXPLORER still owns the keyboard and every `w` below is
      // swallowed — the footer is what gives it away.
      { keys: ["enter"], waitFor: "(file)", settleMs: 600 },
      { keys: ["enter"], settleMs: 800 },
      // Setup is not recorded, so waiting here is free — and it is the only
      // place the language server's startup can be paid for. Once it is up the
      // round trips are short (measured: 470ms for a definition, 40ms for a
      // hover), which is what lets the beats below wait on text instead of
      // holding a fixed guess.
      { keys: [], settleMs: 6000 },
      // Top of the view, so the first `w` is the same identifier every run.
      { keys: ["text:<"], settleMs: 800 },
    ],
    beats: [
      // SEVEN hops, onto the CALL rather than the import specifier — jumping
      // from an import looks like following an import, not like asking what a
      // function does. The count is measured, not reasoned about: `w` starts at
      // the top of the file (nothing scrolls it, the file fits the pane), and
      // the tokens before the call are the imported name, the module, `summary`,
      // `ms`, and two the tokenizer finds inside the annotation and template.
      // Words inside a template string ARE hops, which is why the prose in
      // `summary` sits after the call and not before it.
      step("text:w", "hop to the call", { settleMs: 420 }),
      step("text:w", undefined, { settleMs: 260 }),
      step("text:w", undefined, { settleMs: 260 }),
      step("text:w", undefined, { settleMs: 260 }),
      step("text:w", undefined, { settleMs: 260 }),
      step("text:w", undefined, { settleMs: 260 }),
      step("text:w", undefined, { settleMs: 700 }),
      // waitFor, not a long settle: the beat ends when the answer is on screen,
      // so the clip holds a result rather than an empty wait. The old 4s guess
      // spent eight played seconds per beat watching a settled frame.
      step("text:g", "jump to where it is defined", {
        waitFor: "duration.ts",
        settleMs: 400,
        holdMs: 2200,
      }),
      step("text:K", "read its signature without leaving", {
        waitFor: "formatDuration(ms: number",
        settleMs: 400,
        holdMs: 2600,
      }),
      step("shift-tab", "come back where you were", {
        waitFor: "report.ts",
        settleMs: 400,
        holdMs: 2000,
      }),
    ],
    note: "Code navigation: w to an identifier, g to its definition, shift+tab back.",
  },
  // Patch building splits the same way staging does: the page explains
  // collecting a file, collecting lines, and choosing what to do with the
  // result, so each gets its own clip under its own heading.
  //
  // Panel 4 is the commits slot (PANEL_ORDER), where a custom patch starts.
  {
    id: "patch-file",
    cols: 100,
    rows: 28,
    config: FLOW_CONFIG,
    setup: [{ keys: ["text:4"], waitFor: "Commits", settleMs: 600 }],
    beats: [
      step("enter", "open the files of a commit", { settleMs: 800 }),
      step("text: ", "take a whole file into the patch", { settleMs: 700, holdMs: 2000 }),
    ],
    note: "Starting a custom patch by taking one file out of a commit.",
  },
  {
    id: "patch-lines",
    cols: 100,
    rows: 28,
    config: FLOW_CONFIG,
    setup: [
      { keys: ["text:4"], waitFor: "Commits", settleMs: 600 },
      { keys: ["enter"], settleMs: 800 },
      // Onto the second file, so the clip shows line selection rather than
      // repeating the whole-file beat of the clip above.
      { keys: ["down"], settleMs: 400 },
    ],
    beats: [
      step("enter", "open a file to choose lines", { settleMs: 900 }),
      step("text:v", "select them", { settleMs: 600 }),
      step("text:j", undefined, { settleMs: 300 }),
      step("text:j", undefined, { settleMs: 400 }),
      step("text: ", "add only those lines", { settleMs: 700, holdMs: 2200 }),
    ],
    note: "Taking part of a file into the patch, line by line.",
  },
  {
    id: "patch-options",
    cols: 100,
    rows: 28,
    config: FLOW_CONFIG,
    setup: [
      { keys: ["text:4"], waitFor: "Commits", settleMs: 600 },
      { keys: ["enter"], settleMs: 800 },
      // The menu is empty of meaning without a patch, so one is collected off
      // camera first.
      { keys: ["text: "], settleMs: 700 },
    ],
    beats: [
      step("ctrl-p", "open the patch options", { settleMs: 900, holdMs: 2600 }),
    ],
    note: "What you can do with a patch once it holds something.",
  },
  {
    id: "search",
    cols: 100,
    rows: 28,
    config: FLOW_CONFIG,
    setup: [{ keys: ["text:E"], waitFor: "git panels", settleMs: 600 }],
    beats: [
      step("text:/", "filter the whole working tree", { waitFor: "esc clear", settleMs: 400 }),
      // Typed one character at a time: the point of this flow is watching the
      // list narrow, which a single `send` of the whole query would skip past.
      step("text:p", "type it however you remember it", { settleMs: 200 }),
      step("text:a", undefined, { settleMs: 200 }),
      step("text:t", undefined, { settleMs: 200 }),
      step("text:c", undefined, { settleMs: 200 }),
      step("text:h", undefined, { settleMs: 200 }),
      step("text:t", undefined, { settleMs: 200 }),
      step("text:s", undefined, { waitFor: "patch.ts", settleMs: 400 }),
      step("enter", "open what you found", { settleMs: 600, holdMs: 1800 }),
    ],
    note: "Fuzzy file search: the dot is optional, the order is not.",
  },
  // Conflicts, in two clips: taking a side, and finishing the merge. Both
  // record in a repository that is already stopped mid-merge.
  {
    id: "conflict-take",
    cols: 100,
    rows: 28,
    config: FLOW_CONFIG,
    seed: seedConflictFixture,
    setup: [{ keys: ["enter"], settleMs: 1200 }],
    beats: [
      step("text:j", "move between the two sides", { settleMs: 700 }),
      step("text: ", "take the side under the cursor", { settleMs: 800, holdMs: 2200 }),
    ],
    note: "The resolve view: both sides of one conflict, and the key that picks one.",
  },
  {
    id: "conflict-finish",
    cols: 100,
    rows: 28,
    config: FLOW_CONFIG,
    seed: seedConflictFixture,
    setup: [
      // Resolve the one conflict off camera. The clip is about what comes
      // AFTER a resolution, and the resolve view has its own clip above.
      { keys: ["enter"], settleMs: 1200 },
      { keys: ["text: "], settleMs: 800 },
      { keys: ["escape"], settleMs: 800 },
    ],
    beats: [
      step("text: ", "stage the resolved file", { settleMs: 800, holdMs: 1600 }),
      step("text:m", "open the merge options", { settleMs: 900 }),
      step("text:c", "continue the merge", { settleMs: 1400, holdMs: 2600 }),
    ],
    note: "Staging the resolved file, then continuing the paused merge.",
  },
  // Commit and amend. The default fixture already has one file staged, so
  // these open the editor without a setup beat.
  {
    id: "commit",
    cols: 100,
    rows: 28,
    config: FLOW_CONFIG,
    beats: [
      step("text:c", "open the message editor", { waitFor: "Commit", settleMs: 900 }),
      step("text:cells: measure width once per row", undefined, { settleMs: 700 }),
      step("ctrl-s", "write the commit", { settleMs: 1200, holdMs: 2400 }),
    ],
    note: "Committing what is staged, from the message editor.",
  },
  {
    id: "amend",
    cols: 100,
    rows: 28,
    config: FLOW_CONFIG,
    beats: [
      step("text:A", "amend the last commit", { waitFor: "Amend", settleMs: 1200 }),
      step("text: — and the cache", undefined, { settleMs: 700 }),
      step("ctrl-s", "keep the message, add the changes", { settleMs: 1200, holdMs: 2400 }),
    ],
    note: "Amend: the old message is prefilled, and the staged changes join it.",
  },
  // History editing. Panel 4 is the commits slot.
  {
    id: "history-plan",
    cols: 100,
    rows: 28,
    config: FLOW_CONFIG,
    setup: [
      { keys: ["text:4"], waitFor: "Commits", settleMs: 700 },
      // `i` plans a rebase down to the SELECTED commit, so it refuses on the
      // newest one: "need at least two commits to rebase". Move down first.
      { keys: ["text:j"], settleMs: 350 },
      { keys: ["text:j"], settleMs: 350 },
      { keys: ["text:j"], settleMs: 500 },
    ],
    beats: [
      step("text:i", "open the rebase plan", { settleMs: 1400 }),
      step("text:j", "move to a commit", { settleMs: 500 }),
      step("text:s", "mark it to squash", { settleMs: 800, holdMs: 1400 }),
      step("text:j", undefined, { settleMs: 400 }),
      step("text:d", "and mark another to drop", { settleMs: 800, holdMs: 1800 }),
      step("enter", "run the whole plan at once", { settleMs: 1000 }),
      // Every command that loses work goes through a confirm. The plan is the
      // biggest of them, so the clip shows the question and the answer.
      step("text:y", "confirm the rewrite", { settleMs: 5000, holdMs: 2600 }),
    ],
    note: "The rebase plan editor: mark the commits, then execute once.",
  },
  {
    id: "history-fixup",
    cols: 100,
    rows: 28,
    config: FLOW_CONFIG,
    setup: [
      { keys: ["text:4"], waitFor: "Commits", settleMs: 700 },
      { keys: ["text:j"], settleMs: 400 },
    ],
    beats: [
      // Both verbs ask first, so each clip is key-then-answer. The answers are
      // unlabelled, which keeps them inside the clip their key opened.
      step("text:F", "make a fixup for this commit", { settleMs: 1100 }),
      step("text:y", undefined, { settleMs: 2500, holdMs: 1600 }),
      step("text:S", "then fold every fixup in", { settleMs: 1100 }),
      step("text:y", undefined, { settleMs: 5000, holdMs: 2400 }),
    ],
    note: "The fixup loop: F records the fix against a commit, S squashes them all.",
  },
  // Branches. Panel 3 is the branches slot; the fixture has a real bare remote
  // with upstream tracking, so a push here is a genuine push.
  {
    id: "branch-new",
    cols: 100,
    rows: 28,
    config: FLOW_CONFIG,
    setup: [{ keys: ["text:3"], waitFor: "Branches", settleMs: 700 }],
    beats: [
      step("text:n", "start a branch here", { settleMs: 900 }),
      step("text:retry-backoff", undefined, { settleMs: 700 }),
      step("enter", "create it and check it out", { settleMs: 1400, holdMs: 2400 }),
    ],
    note: "A new branch from the commit under the cursor.",
  },
  {
    id: "branch-push",
    cols: 100,
    rows: 28,
    config: FLOW_CONFIG,
    setup: [{ keys: ["text:3"], waitFor: "Branches", settleMs: 700 }],
    beats: [
      step("text:P", "push the branch", { settleMs: 3500, holdMs: 2600 }),
    ],
    note: "Pushing to the fixture's own bare remote; the ahead marker clears.",
  },
  // The review hand-off, recorded inside a herdr session built for it.
  {
    id: "review",
    // Two panes side by side, so the frame is wide — 150x44 keeps it near 16:9
    // rather than the letterbox that 180x34 produced.
    cols: 150,
    rows: 44,
    // A ~90-column pane cannot hold two diff columns, so this flow reads the
    // diff stacked, and gives the sidebar the least room stage allows.
    config: { ...FLOW_CONFIG, diffLayout: "stack", sidebarWidth: 0.2 },
    // The agent's pane wears the OPERATOR's themes, not anything set here:
    // herdr reads ~/.config/herdr/config.toml and the agent its own settings.
    // Both must be dark or the clip records a light pane beside dark stage and
    // reads as two different applications. Recorded with herdr's `catppuccin`
    // and the agent's `dark`.
    host: { session: "stage-flow-review", agent: "claude" },
    setup: [
      // Into the diff of the first changed file.
      { keys: ["text:0"], settleMs: 1500 },
    ],
    beats: [
      // In select mode `j` MOVES the cursor, it does not extend — measured, by
      // reading which line the comment reported. `v` starts on line 10, so
      // three steps reach the changed line.
      step("text:v", "put the cursor on the changed line", { settleMs: 800 }),
      step("text:j", undefined, { settleMs: 300 }),
      step("text:j", undefined, { settleMs: 300 }),
      step("text:j", undefined, { settleMs: 500 }),
      step("text:c", "write the comment where it belongs", { settleMs: 1200 }),
      // The comment has to be true of the line it lands on: this hunk swaps
      // `return null` for `return emptyPlan(file)`.
      step("text:emptyPlan changes the contract — callers testing for null break", undefined, { settleMs: 900 }),
      step("ctrl-s", "the card docks to the line", { settleMs: 1200, holdMs: 2000 }),
      step("text:#", "open every comment in one place", { settleMs: 1200, holdMs: 1800 }),
      // Waits for the review to LAND next door rather than holding a fixed 7s
      // guess — the guess ran the clip to 36s, most of it watching the agent
      // start work, which is not what this clip is about. The paste marker is
      // the agent echoing what it received, so it is the first frame that
      // proves the hand-off and the last one worth keeping.
      step("text:s", "send the review to the agent next door", {
        waitFor: "Pasted",
        // Past the paste marker by a little, so the agent is visibly working on
        // it rather than frozen the instant it arrived — settle is recorded
        // time and doubles at SLOW, hold is already played time. Tuned to land
        // the clip at ~30s.
        settleMs: 2500,
        holdMs: 5000,
      }),
    ],
    note: "The loop: comment on the diff, collect, and hand it to the agent.",
  },
  // The settings modal. `;` opens it; tab moves between theme, options, keys
  // and about.
  {
    id: "settings-options",
    cols: 100,
    rows: 28,
    config: FLOW_CONFIG,
    // FOUR j, to Sidebar width — the options are ordered Diff layout, Wrap
    // lines, Diff context, Rename similarity, Sidebar width, and the cursor
    // starts on the first. Rename similarity was the old landing spot and
    // demonstrated nothing: `enter` moved a percentage no pixel reflected.
    beats: [
      step("text:;", "open the settings", { settleMs: 1100 }),
      step("tab", "move to the options", { settleMs: 900 }),
      step("text:j", "pick a setting", { settleMs: 350 }),
      step("text:j", undefined, { settleMs: 350 }),
      step("text:j", undefined, { settleMs: 350 }),
      step("text:j", undefined, { settleMs: 500 }),
      // Twice: the presets step 0.05, and 30% to 40% moves the panels ten
      // columns rather than five.
      step("enter", "widen the sidebar", { settleMs: 700 }),
      step("enter", undefined, { settleMs: 900 }),
      // The modal covers the sidebar's right edge, so the width it just changed
      // is only legible once the modal is gone.
      step("escape", "the panels keep it", { settleMs: 1200, holdMs: 2600 }),
    ],
    note: "The options tab: every setting applies to the running app.",
  },
  {
    id: "settings-keys",
    cols: 100,
    rows: 28,
    config: FLOW_CONFIG,
    setup: [
      { keys: ["text:;"], settleMs: 1100 },
      { keys: ["tab"], settleMs: 600 },
      { keys: ["tab"], settleMs: 900 },
    ],
    beats: [
      step("text:/", "find the binding", { settleMs: 800 }),
      step("text:stash", undefined, { settleMs: 900 }),
      step("enter", "select it", { settleMs: 800 }),
      step("enter", "then press the key you want", { settleMs: 1000 }),
      step("text:X", undefined, { settleMs: 1400, holdMs: 2600 }),
    ],
    note: "Rebinding by pressing the key, on the keys tab.",
  },
  {
    id: "diff-layout",
    cols: 110,
    rows: 30,
    // Starts SPLIT so the clip can show the other layout being chosen.
    config: { ...FLOW_CONFIG, diffLayout: "split" },
    setup: [{ keys: ["text:0"], settleMs: 1200 }],
    beats: [
      step("text:}", "widen the context around a hunk", { settleMs: 900, holdMs: 1600 }),
      step("ctrl-w", "show the whitespace", { settleMs: 900, holdMs: 1600 }),
      step("text:M", "or read the whole file", { settleMs: 1200, holdMs: 2200 }),
    ],
    note: "The knobs that change how a diff reads, applied live.",
  },
];