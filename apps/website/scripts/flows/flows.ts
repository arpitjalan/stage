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
  {
    id: "staging",
    // Wider than this and the terminal text is unreadable once the video is
    // scaled into the page.
    cols: 100,
    rows: 28,
    config: FLOW_CONFIG,
    setup: [
      // Start on the SECOND file: the whole-file beat consumes whichever file it
      // lands on, and patch.ts is the one with two hunks — the only file in the
      // fixture that can show hunk staging and line staging after each other.
      { keys: ["text:j"], settleMs: 300 },
    ],
    beats: [
      // Coarse to fine, which is also the order you reach for them in.
      // termctrl has no `space` atom — a literal space goes through `text:`.
      step("text: ", "stage a whole file", { settleMs: 600, holdMs: 1600 }),
      step("text:k", "move to one you want to split", { settleMs: 400 }),
      step("enter", "open the staging editor", { waitFor: "Staging:", settleMs: 500 }),
      step("text:a", "take a whole hunk", { settleMs: 500 }),
      step("text: ", "stage just that hunk", { settleMs: 600, holdMs: 1600 }),
      // Staging a hunk rebuilds the row stream and leaves the cursor at the
      // END of what remains, so counting `j`s from here selected context rows
      // and the apply refused with "no changed lines selected". `<` is the
      // only position in the pane that is the same every run.
      step("text:<", "back to the top", { settleMs: 400 }),
      step("text:j", "or move by line", { settleMs: 250 }),
      step("text:j"),
      step("text:j"),
      step("text:j", undefined, { settleMs: 300 }),
      step("text:v", "select exactly what you accept", { settleMs: 400 }),
      step("text:j", undefined, { settleMs: 400 }),
      step("text: ", "and stage only those lines", { settleMs: 600, holdMs: 2000 }),
    ],
    note: "Staging at three granularities: whole file, hunk, and individual lines.",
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
  {
    id: "patch",
    cols: 100,
    rows: 28,
    config: FLOW_CONFIG,
    setup: [
      // Panel 4 is the commits slot (PANEL_ORDER), where a custom patch starts.
      { keys: ["text:4"], waitFor: "Commits", settleMs: 600 },
    ],
    beats: [
      step("enter", "open a commit's files", { settleMs: 600 }),
      step("text: ", "take a whole file into the patch", { settleMs: 450 }),
      step("down", "or move to another", { settleMs: 200 }),
      step("enter", "and pick just some of its lines", { settleMs: 600 }),
      step("text:v", "select them", { settleMs: 400 }),
      step("text:j", undefined, { settleMs: 250 }),
      step("text:j", undefined, { settleMs: 250 }),
      step("text: ", "add them to the patch", { settleMs: 450 }),
      step("ctrl-p", "then choose what to do with it", { settleMs: 600, holdMs: 2200 }),
    ],
    note: "Patch building: collect lines out of a commit, then apply or move them.",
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
