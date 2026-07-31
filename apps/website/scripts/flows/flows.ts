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
    // Hover and definition results render in the info strip above the footer.
    overlayClearRows: 2,
    setup: [
      { keys: ["text:6"], waitFor: "Explorer", settleMs: 400 },
      { keys: ["text:/"], waitFor: "esc clear", settleMs: 300 },
      { keys: ["text:patchts"], waitFor: "patch.ts", settleMs: 400 },
      { keys: ["enter"], settleMs: 600 },
      { keys: ["text:v"], waitFor: "(file)", settleMs: 600 },
      // The language server needs to be up before the first jump, or `g`
      // reports "no definition" and the flow records the failure.
      { keys: ["text:0"], settleMs: 4000 },
      // Top of the view, so the first `w` is the same identifier every run.
      { keys: ["text:<"], settleMs: 800 },
    ],
    beats: [
      // TWO steps, measured: from the top of the view, w×1 and w×3 leave `g`
      // with nowhere to go, w×2 lands somewhere that resolves to another file
      // (patch.ts → parse.ts) and w×4 reaches types.ts. The symbol picker was
      // tried first and is worse — it lands on a declaration, `w` then steps
      // onto that function's own parameters, and go-to-definition on a
      // parameter resolves to itself. Recorded proof of that failure: the
      // header read `src/core/patch.ts` at every single marker.
      step("text:w", "put the cursor on an identifier", { settleMs: 900 }),
      step("text:w", undefined, { settleMs: 900 }),
      // LSP round trips are slow and unbounded; these settles are generous on
      // purpose. A short one records "resolving definition…" and nothing else.
      step("text:g", "jump to where it is defined", { settleMs: 4000 }),
      // Hover AFTER the jump, never before: what w×2 selects is a module
      // specifier, and hovering one prints the resolved ABSOLUTE PATH into the
      // frame (see the mockups README). At the destination the cursor is on a
      // real symbol, so the hover is both safe and worth reading.
      step("text:K", "read its signature without leaving", { settleMs: 4000 }),
      step("shift-tab", "come back where you were", { settleMs: 2000, holdMs: 2000 }),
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
    setup: [{ keys: ["text:6"], waitFor: "Explorer", settleMs: 600 }],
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
];
