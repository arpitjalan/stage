/**
 * What to capture. Every shot boots the real binary in the fixture repo, drives
 * real keys, and dumps the resulting screen — so a shot can only show what the
 * app actually renders. Adding a feature to the landing page means adding the
 * keys that reach it, not drawing it.
 */

import type { StageConfig } from "../../../tui/src/core/config";
import type { Crop } from "./render";

export type Step = {
  /** Key atoms in termctrl notation: "text:v", "down", "enter", "escape". */
  keys: string[];
  /** Visible text that must appear before the frame is dumped. */
  waitFor?: string;
  /** Extra settle time, for results with no predictable text to wait on. */
  settleMs?: number;
  /** What this step is for. Never rendered — it documents the key sequence for
   *  whoever edits it next, which is the hardest part of these specs to read. */
  label: string;
};

export type Shot = {
  id: string;
  cols: number;
  rows: number;
  /** Config written to XDG_CONFIG_HOME/stage/config.json before boot, in
   *  stage's FLAT field names — capture.ts nests it through the app's own
   *  toConfigFile, so a field renamed in the schema fails here. */
  config: Partial<Omit<StageConfig, "keys">>;
  /** Keys driven (and awaited) before the first frame. */
  setup?: Step[];
  /** The step whose screen is captured. Exactly one; renderShot enforces it. */
  steps?: Step[];
  crop?: Crop;
  /** Language-server ids to pre-trust (lsp/servers.ts), e.g. ["typescript"]. */
  trustServers?: string[];
  note: string;
};

/** Hero and feature vignettes share these preferences: the layout Niko wants
 *  on the landing page (flat file list, side-by-side diff), both of which are
 *  real config options (core/config.ts: fileTree, diffLayout). */
/**
 * Every one-third bento cell renders the same grid, so the vignettes are the
 * same height on the page. Crops with different row counts scale to different
 * heights and the row of cells looks ragged.
 */
const NARROW_COLS = 40;
const NARROW_ROWS = 16;
/** A span-2 cell is wider, so its columns are narrower and its rows shorter —
 *  17 of them render the same pixel height as 16 narrow ones (measured). */
const WIDE_ROWS = 17;

const LANDING_CONFIG = {
  fileTree: false,
  diffLayout: "split",
  autoFetch: false,
  confirmOnQuit: false,
};

export const SHOTS: Shot[] = [
  {
    id: "hero",
    cols: 132,
    // Taller than the rest, and the context is opened to EARN the height: at 30
    // rows with the default 3 lines of context the diff ran out at row 23 and
    // left five blank ones, so more rows alone would only have added more empty
    // pane. 12 lines expands what the diff collapsed as "9 unchanged lines" and
    // "4 unchanged lines", which fills the frame with the file's real head —
    // imports and the doc comment — and leaves one blank row before the footer.
    rows: 38,
    config: { ...LANDING_CONFIG, diffContext: 12 },
    // The opening screen, untouched: four changed files, the cursor on
    // src/core/patch.ts, its diff side by side, and the real footer hints.
    steps: [{ keys: [], waitFor: "Files", label: "reviewing src/core/patch.ts" }],
    note: "Files panel flat (fileTree:false), diff side-by-side (diffLayout:split).",
  },
  /**
   * The hero a PHONE gets. Not a crop of the wide one — a separate capture,
   * because the wide frame cannot be made to fit: 132 columns need a 4.5px font
   * at 390px, the floor is 9, and below that TermMockup gives up and scrolls,
   * leaving the leftmost 63 columns on screen of which 41 are sidebar.
   *
   * 70 columns is the NARROWEST capture that can exist — MIN_TERMINAL_WIDTH,
   * below which stage refuses to draw. At 9px it needs 379px, which fits a
   * 390px viewport only edge to edge, hence the full-bleed rule on the page.
   *
   * The sidebar is gone because it cannot be made small: sidebarWidth is a
   * fraction with a 30-column floor (SIDEBAR_MIN_COLUMNS), so every setting
   * from 0.2 to 0.4 renders the same 30 columns here — 46% of the frame, and
   * the diff then wraps every other line. Screen mode drops it to zero, which
   * is a real app state (`+`), and buys the diff all 70 columns unwrapped.
   */
  {
    id: "hero-mobile",
    cols: 70,
    rows: 24,
    // stack, not split: 48 columns of diff cannot hold two comparison columns.
    // sidebarWidth 0.2 is the narrowest stage allows, so the panels take 12
    // columns instead of 18 and the code gets the rest.
    config: { ...LANDING_CONFIG, diffLayout: "stack" },
    setup: [
      { keys: ["text:0"], waitFor: "scroll", label: "focus the main pane" },
      { keys: ["text:+"], settleMs: 500, label: "screen mode: the sidebar goes away" },
    ],
    steps: [{ keys: [], label: "the diff, full width" }],
    note: "TRIAL: the hero at phone width, no sidebar.",
  },
  {
    id: "staging",
    cols: 132,
    rows: 34,
    config: LANDING_CONFIG,
    // One key per step. Keys batched into a single send arrive faster than the
    // staging pane re-lays its row stream, and the extras get dropped — the
    // capture then silently shows a bare cursor where a selection was intended.
    setup: [
      { keys: ["enter"], waitFor: "Staging:", label: "open the staging editor" },
      // Five rows down is the first ADDED line; v then three more covers the
      // whole four-line addition and stops before the following context row.
      ...Array.from({ length: 5 }, () => ({ keys: ["text:j"], settleMs: 220, label: "down" })),
      { keys: ["text:v"], settleMs: 320, label: "start the line selection" },
      ...Array.from({ length: 3 }, () => ({ keys: ["text:j"], settleMs: 220, label: "extend" })),
    ],
    steps: [{ keys: [], label: "line selection in the staging editor" }],
    // x=40 keeps the hunk-marker column that sits at the pane's left edge.
    crop: { x: 40, y: 0, cols: 92, rows: WIDE_ROWS },
    note: "The real staging editor: enter on a file, v to select lines.",
  },
  /**
   * The staging editor a PHONE gets, for the hero's reasons: 92 columns need a
   * 6.5px font at 390px and the floor is 9, so the wide crop scrolls.
   *
   * 101 columns is arithmetic, not taste: the sidebar is max(30, floor(w×0.3)),
   * which is 30 here, the divider takes 1, and that leaves the editor exactly
   * the 70 columns a phone can show. Cropping past the divider then yields a
   * full-width editor rather than the 39 columns a 70-column capture would give
   * it — the sidebar cannot be dropped here as it is on the hero, because `+`
   * is a global key and the staging context is isolated from the global chain.
   */
  {
    id: "staging-mobile",
    cols: 101,
    rows: 30,
    config: { ...LANDING_CONFIG, diffLayout: "stack" },
    setup: [
      { keys: ["enter"], waitFor: "Staging:", label: "open the staging editor" },
      ...Array.from({ length: 5 }, () => ({ keys: ["text:j"], settleMs: 220, label: "down" })),
      { keys: ["text:v"], settleMs: 320, label: "start the line selection" },
      ...Array.from({ length: 3 }, () => ({ keys: ["text:j"], settleMs: 220, label: "extend" })),
    ],
    steps: [{ keys: [], label: "line selection, at phone width" }],
    crop: { x: 31, y: 1, cols: 70, rows: 19 },
    note: "The staging editor at phone width, cropped past the panels.",
  },
  {
    id: "explorer",
    cols: 132,
    rows: 34,
    config: LANDING_CONFIG,
    // Each expand is its own step: keys inside one `send` arrive faster than the
    // panel remounts its rows, and a swallowed `down` silently expands the wrong
    // directory (the capture would still succeed, just showing the wrong tree).
    setup: [
      { keys: ["text:E"], waitFor: "Explorer Search", label: "jump to the explorer" },
      { keys: ["down"], label: "cursor to src/" },
      { keys: ["enter"], waitFor: "core/", label: "expand src/" },
      { keys: ["down"], label: "cursor to src/core/" },
      { keys: ["enter"], waitFor: "gitRunner.ts", label: "expand src/core/" },
    ],
    steps: [{ keys: ["down", "down", "down"], label: "browsing the whole working tree" }],
    crop: { x: 0, y: 0, cols: 40, rows: NARROW_ROWS },
    note: "Panel 6, the working-tree explorer.",
  },
  {
    id: "filter",
    cols: 132,
    rows: 34,
    config: LANDING_CONFIG,
    setup: [
      { keys: ["text:E"], waitFor: "Explorer Search", label: "jump to the explorer" },
      // The input must be focused before the query is typed, or the letters
      // dispatch as global keys (a stray "c" opens the commit modal).
      { keys: ["text:/"], waitFor: "esc clear", label: "focus the filter input" },
    ],
    steps: [{ keys: ["text:patchts"], label: "fuzzy filter: patchts still matches patch.ts" }],
    crop: { x: 0, y: 0, cols: 40, rows: NARROW_ROWS },
    note: "The inline / filter, subsequence-matched by fff.",
  },
  {
    id: "review",
    // Narrow for the same reason codenav is — a one-third bento cell — and by
    // the same arithmetic: the sidebar floors at 30 columns and the divider
    // takes 1, which leaves the main pane at exactly NARROW_COLS.
    // The wait below is the PANEL HEADER, not a footer hint: at this width the
    // footer truncates before "git panels" (which it used to wait on), and a
    // notice would replace the hints entirely at any width.
    cols: 71,
    // Tall enough for the WHOLE diff plus the card to render without the pane
    // scrolling — only then can the crop sit wherever it likes, with code both
    // above and below the comment. A pane that has to scroll pins the card to
    // its bottom edge (it scrolls the minimum that keeps the cursor visible),
    // and no crop can put code after it. The app's full-width footer is far
    // below the crop; the save/cancel hints in frame are the composer's OWN
    // footer, rendered inside the pane.
    rows: 34,
    // STACKED, not split: two columns inside a 40-column pane leave about 17
    // characters of code each, which is unreadable at cell size. wrap:false for
    // codenav's reason — clipping reads as a viewport into wider code, where
    // wrapping breaks every line in two.
    config: { ...LANDING_CONFIG, diffLayout: "stack", wrap: false },
    setup: [
      { keys: ["text:0"], waitFor: "scroll", label: "focus the diff" },
      { keys: ["text:v"], waitFor: "yank", label: "v — line select mode" },
      // Four rows down is the first line of the added `if` block; v anchors
      // there and three more carry the range to 13-16, the whole addition.
      ...Array.from({ length: 4 }, () => ({ keys: ["text:j"], settleMs: 220, label: "down" })),
      { keys: ["text:v"], settleMs: 320, label: "anchor the range" },
      ...Array.from({ length: 3 }, () => ({ keys: ["text:j"], settleMs: 220, label: "extend" })),
      { keys: ["text:c"], waitFor: "save comment", label: "c — compose at the line" },
      // Sized to wrap to exactly TWO rows in a 40-column pane (~35 characters
      // each): three pushed the trailing context out of the crop, one reads as
      // an afterthought next to the diff it sits in.
      {
        keys: ["text:guard the empty-hunks case — emptyPlan still writes a header"],
        settleMs: 320,
        label: "type the comment",
      },
    ],
    // Captured with the composer still OPEN, not saved: the card carries its own
    // `ctrl+s save · esc cancel` footer while composing, which is the half of
    // the arc a saved note cannot show.
    steps: [{ keys: [], settleMs: 500, label: "composing the comment inline" }],
    // y=4 opens the frame on the collapsed-context marker, so the 16 rows read
    // top to bottom as: unchanged lines · context · the change · the comment ·
    // more code. Starting at 0 would spend three rows on the pane's file header.
    crop: { x: 31, y: 4, cols: NARROW_COLS, rows: NARROW_ROWS },
    note: "The real reviewer arc: v to select lines, c to compose at the line.",
  },
  {
    id: "codenav",
    // Narrow on purpose: this vignette sits in a one-third bento cell, and a
    // 90-column crop would scale to ~6px there. 70 is the app's own minimum
    // width (MIN_TERMINAL_WIDTH); the sidebar floors at 30 columns, leaving a
    // 39-column main pane that stays legible at cell size — and the hover strip
    // character-wraps its signature exactly as the app does at this width.
    // 71 wide because the sidebar floors at 30 columns and the divider takes 1,
    // which leaves the main pane at exactly NARROW_COLS.
    cols: 71,
    // One row taller than the crop so the full-width footer falls outside it —
    // an x-offset crop would slice it mid-word.
    rows: NARROW_ROWS + 1,
    // wrap defaults to TRUE (main.tsx), which in a 39-column pane breaks every
    // import across two rows. Clipping reads as a viewport into wider code,
    // which is what this vignette wants.
    config: { ...LANDING_CONFIG, wrap: false },
    trustServers: ["typescript"],
    setup: [
      { keys: ["text:E"], waitFor: "Explorer Search", label: "jump to the explorer" },
      { keys: ["text:/"], waitFor: "esc clear", label: "focus the filter" },
      { keys: ["text:patchts"], waitFor: "patch.ts", label: "find patch.ts" },
      { keys: ["enter"], label: "open it" },
      { keys: ["text:v"], waitFor: "(file)", label: "cycle to the whole-file view" },
      { keys: ["text:0"], settleMs: 2500, label: "focus the read view" },
      // s opens the symbol picker and a bare enter takes the first symbol —
      // which lands the cursor on the declaration, so K resolves to the
      // function's own signature rather than an import alias.
      { keys: ["text:s"], settleMs: 2500, label: "s — symbol picker" },
      { keys: ["enter"], settleMs: 1500, label: "jump to buildSelection" },
    ],
    steps: [{ keys: ["text:K"], settleMs: 4000, label: "K — hover from the language server" }],
    crop: { x: 31, y: 0, cols: NARROW_COLS, rows: NARROW_ROWS },
    note: "Real LSP hover (typescript-language-server) in the read view.",
  },
];

/**
 * The captures' themes — a designed light/dark PAIR, so the two never look like
 * different products. Chosen for what the PANELS come out as, not the editor
 * background: stage derives its chrome as blendHex(foreground, background, 0.08)
 * (theme.ts), so a mockup's dominant colour is always LIGHTER than the theme it
 * was captured in, and on a near-black page that grey is what reads as a slab.
 *
 * Computed across every bundled theme against the site's #0c0c0f: black is the
 * only floor low enough for the lift not to matter — vitesse-black's panels land
 * at #121110, about 8 from the page, where the next best is 23 and the previous
 * choice was 31. vitesse-light pairs with it and is the closest on the light
 * side too (#f7f7f7 against #fafafa).
 *
 * These are the CAPTURE themes, not the app's default (theme.ts owns that).
 */
export const THEMES = [
  { id: "dark", theme: "vitesse-black" },
  { id: "light", theme: "vitesse-light" },
];