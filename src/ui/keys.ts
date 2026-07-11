import type { KeyEvent } from "@opentui/core";

/** Where keyboard focus lives. Side panels share the "list" bindings. */
export type PanelId = "status" | "files" | "branches" | "commits" | "stash";
export type FocusArea = PanelId | "main";

export const PANEL_ORDER: PanelId[] = ["status", "files", "branches", "commits", "stash"];

/**
 * Binding contexts, dispatched most-specific-first (see contextChain). One
 * table drives dispatch, the footer hints, and the help modal, so what a key
 * does, what the footer says, and what help lists can never drift apart.
 */
export type KeyContext =
  | "conflict"
  | "staging"
  | "log"
  | "main"
  | "files"
  | "branches"
  | "commits"
  | "stash"
  | "list"
  | "global";

export interface KeyBinding {
  /** Stable action id the App maps to a handler, e.g. "files.stage". */
  id: string;
  /** Display string for footer/help ("j/k", "space", "ctrl+s"). */
  keys: string;
  label: string;
  match: (key: KeyEvent) => boolean;
  /** false = help-only (footer stays short). Default true. */
  footer?: boolean;
  /** false = omit from the help modal too (hidden twins like "k" of "j/k"). */
  help?: boolean;
  /**
   * Extra primary keys this binding's matcher consumes beyond keys' first
   * segment, so footer dedupe can suppress later contexts' hints for them
   * (e.g. staging.back displays "esc" but also claims "q").
   */
  claims?: string[];
}

// ── matchers ──────────────────────────────────────────────────────────────────

function isPlain(key: KeyEvent) {
  return !key.ctrl && !key.meta && !key.option;
}

/** Lowercase letter/char without any modifier (shift excluded: see shifted()). */
function plain(char: string) {
  return (key: KeyEvent) =>
    isPlain(key) && !key.shift && (key.name === char || key.sequence === char);
}

/** Shifted letter: terminals report lowercase `name` + shift, or the sequence. */
function shifted(upper: string) {
  const lower = upper.toLowerCase();
  return (key: KeyEvent) =>
    isPlain(key) && (key.sequence === upper || (key.shift === true && key.name === lower));
}

function special(...names: string[]) {
  return (key: KeyEvent) => names.includes(key.name);
}

function anyOf(...matchers: Array<(key: KeyEvent) => boolean>) {
  return (key: KeyEvent) => matchers.some((matcher) => matcher(key));
}

function ctrl(char: string) {
  return (key: KeyEvent) => key.ctrl === true && key.name === char;
}

export function isEscapeKey(key: KeyEvent) {
  return key.name === "escape" || key.name === "esc" || key.sequence === "\u001b";
}

export function isEnterKey(key: KeyEvent) {
  return key.name === "return" || key.name === "enter";
}

const isSpace = (key: KeyEvent) =>
  isPlain(key) && !key.shift && (key.name === "space" || key.sequence === " ");

const isDown = anyOf(plain("j"), special("down"));
const isUp = anyOf(plain("k"), special("up"));
const isFirst = plain("g");
const isLast = shifted("G");
const isBack = anyOf(isEscapeKey, plain("h"), special("left"));
const isPageDown = anyOf(special("pagedown"), plain("f"), isSpace);
const isPageUp = anyOf(
  special("pageup"),
  plain("b"),
  (key) => key.shift === true && key.name === "space",
);

/** Map the 1..5 panel jump keys to their panel ids. */
export function panelJumpTarget(key: KeyEvent): PanelId | null {
  if (!isPlain(key)) {
    return null;
  }
  const index = Number(key.sequence);
  if (!Number.isInteger(index) || index < 1 || index > PANEL_ORDER.length) {
    return null;
  }
  return PANEL_ORDER[index - 1] ?? null;
}

// Used by modal components/gates, outside table dispatch.
export const isConfirmYesKey = (key: KeyEvent) => plain("y")(key) || isEnterKey(key);
export const isConfirmNoKey = (key: KeyEvent) => isEscapeKey(key) || plain("n")(key);
export const isHelpKey = (key: KeyEvent) => isPlain(key) && key.sequence === "?";
export const isQuitKey = (key: KeyEvent) =>
  plain("q")(key) || (key.ctrl === true && key.name === "c");
export const isDownKey = isDown;
export const isUpKey = isUp;

// ── the table ─────────────────────────────────────────────────────────────────

export const KEY_BINDINGS: Record<KeyContext, KeyBinding[]> = {
  conflict: [
    { id: "op.continue", keys: "C", label: "continue", match: shifted("C") },
    { id: "op.abort", keys: "x", label: "abort", match: plain("x") },
  ],

  staging: [
    {
      id: "staging.back",
      keys: "esc",
      label: "back",
      match: anyOf(isBack, plain("q")),
      claims: ["q"],
    },
    { id: "staging.apply", keys: "space", label: "stage/unstage", match: isSpace },
    { id: "staging.discard", keys: "d", label: "discard", match: plain("d") },
    {
      id: "staging.side",
      keys: "tab",
      label: "other side",
      match: (key) => key.name === "tab" && !key.shift,
    },
    { id: "staging.select", keys: "v", label: "select", match: plain("v") },
    { id: "staging.nextHunk", keys: "]/[", label: "hunk", match: anyOf(plain("]"), shifted("J")) },
    {
      id: "staging.prevHunk",
      keys: "[",
      label: "prev hunk",
      match: anyOf(plain("["), shifted("K")),
      footer: false,
      help: false,
    },
    { id: "staging.down", keys: "j/k", label: "move", match: isDown },
    { id: "staging.up", keys: "k", label: "up", match: isUp, footer: false, help: false },
    {
      id: "staging.halfDown",
      keys: "ctrl+d/u",
      label: "half page",
      match: ctrl("d"),
      footer: false,
    },
    {
      id: "staging.halfUp",
      keys: "ctrl+u",
      label: "half up",
      match: ctrl("u"),
      footer: false,
      help: false,
    },
    { id: "staging.pageDown", keys: "f/b", label: "page", match: isPageDown, footer: false },
    {
      id: "staging.pageUp",
      keys: "b",
      label: "page up",
      match: isPageUp,
      footer: false,
      help: false,
    },
    { id: "staging.first", keys: "g/G", label: "first/last", match: isFirst, footer: false },
    { id: "staging.last", keys: "G", label: "last", match: isLast, footer: false, help: false },
    { id: "staging.commit", keys: "c", label: "commit", match: plain("c") },
    // Staging is deliberately isolated from the global context (contextChain);
    // only help and force-quit reach through, mirroring the pre-table behavior.
    { id: "global.help", keys: "?", label: "help", match: isHelpKey },
    { id: "global.quit", keys: "ctrl+c", label: "quit", match: ctrl("c"), footer: false },
  ],

  log: [
    { id: "log.pick", keys: "space", label: "cherry-pick", match: isSpace },
    { id: "log.down", keys: "j/k", label: "move", match: isDown },
    { id: "log.up", keys: "k", label: "up", match: isUp, footer: false, help: false },
    { id: "log.first", keys: "g/G", label: "first/last", match: isFirst, footer: false },
    { id: "log.last", keys: "G", label: "last", match: isLast, footer: false, help: false },
    { id: "log.back", keys: "esc", label: "back", match: isBack },
  ],

  main: [
    { id: "main.back", keys: "esc", label: "back", match: isBack },
    { id: "main.down", keys: "j/k", label: "scroll", match: isDown },
    { id: "main.up", keys: "k", label: "up", match: isUp, footer: false, help: false },
    { id: "main.halfDown", keys: "d/u", label: "half page", match: anyOf(plain("d"), ctrl("d")) },
    {
      id: "main.halfUp",
      keys: "u",
      label: "half up",
      match: anyOf(plain("u"), ctrl("u")),
      footer: false,
      help: false,
    },
    { id: "main.pageDown", keys: "space/b", label: "page", match: isPageDown },
    { id: "main.pageUp", keys: "b", label: "page up", match: isPageUp, footer: false, help: false },
    { id: "main.first", keys: "g/G", label: "top/bottom", match: isFirst },
    { id: "main.last", keys: "G", label: "bottom", match: isLast, footer: false, help: false },
  ],

  files: [
    { id: "files.stage", keys: "space", label: "stage/unstage", match: isSpace },
    { id: "files.stageAll", keys: "a", label: "toggle all", match: plain("a") },
    { id: "files.discard", keys: "d", label: "discard", match: plain("d") },
    { id: "files.stash", keys: "s", label: "stash", match: plain("s") },
    { id: "files.editHunks", keys: "enter", label: "edit hunks", match: isEnterKey },
  ],

  branches: [
    { id: "branches.checkout", keys: "space", label: "checkout", match: isSpace },
    { id: "branches.new", keys: "n", label: "new", match: plain("n") },
    { id: "branches.delete", keys: "d", label: "delete", match: plain("d") },
    { id: "branches.rename", keys: "R", label: "rename", match: shifted("R") },
    { id: "branches.merge", keys: "m", label: "merge", match: plain("m") },
    { id: "branches.pull", keys: "p/P", label: "pull/push", match: plain("p") },
    {
      id: "branches.push",
      keys: "P",
      label: "push",
      match: shifted("P"),
      footer: false,
      help: false,
    },
    { id: "branches.fetch", keys: "f", label: "fetch", match: plain("f") },
  ],

  commits: [
    { id: "commits.reword", keys: "R", label: "reword", match: shifted("R") },
    { id: "commits.squash", keys: "s", label: "squash", match: plain("s") },
    { id: "commits.fixup", keys: "f", label: "fixup", match: plain("f") },
    { id: "commits.drop", keys: "d", label: "drop", match: plain("d") },
    { id: "commits.revert", keys: "v", label: "revert", match: plain("v") },
    { id: "commits.reset", keys: "x", label: "reset", match: plain("x") },
  ],

  stash: [
    { id: "stash.apply", keys: "a", label: "apply", match: plain("a") },
    { id: "stash.pop", keys: "p", label: "pop", match: plain("p") },
    { id: "stash.drop", keys: "d", label: "drop", match: plain("d") },
  ],

  list: [
    { id: "list.down", keys: "j/k", label: "navigate", match: isDown },
    { id: "list.up", keys: "k", label: "up", match: isUp, footer: false, help: false },
    { id: "list.first", keys: "g/G", label: "first/last", match: isFirst, footer: false },
    { id: "list.last", keys: "G", label: "last", match: isLast, footer: false, help: false },
    {
      id: "list.open",
      keys: "enter",
      label: "focus diff",
      match: anyOf(isEnterKey, plain("l"), special("right")),
      claims: ["l"],
    },
  ],

  global: [
    { id: "global.commit", keys: "c", label: "commit", match: plain("c") },
    { id: "global.amend", keys: "A", label: "amend", match: shifted("A"), footer: false },
    {
      id: "global.jump",
      keys: "1-5",
      label: "jump to panel",
      match: (key) => panelJumpTarget(key) !== null,
      footer: false,
    },
    {
      id: "global.nextPanel",
      keys: "tab",
      label: "next panel",
      match: (key) => key.name === "tab" && !key.shift,
      footer: false,
    },
    {
      id: "global.prevPanel",
      keys: "shift+tab",
      label: "prev panel",
      match: (key) => key.name === "tab" && key.shift === true,
      footer: false,
    },
    { id: "global.refresh", keys: "r", label: "refresh", match: plain("r"), footer: false },
    { id: "global.help", keys: "?", label: "help", match: isHelpKey },
    { id: "global.quit", keys: "q", label: "quit", match: isQuitKey },
  ],
};

/**
 * The dispatch order for a given UI state: most-specific context first, then
 * shared list nav (for side panels), then globals. "conflict" outranks
 * everything while an operation is in progress, which is also why panel hints
 * for the same keys are suppressed in the footer during conflicts.
 */
export function contextChain(state: {
  staging: boolean;
  focus: FocusArea;
  mainIsLog: boolean;
  inConflict: boolean;
}): KeyContext[] {
  // Staging swallows everything except its own rows (which include help and
  // ctrl+c). One exception: during a paused conflict, C/x must stay reachable —
  // the staging editor is exactly where conflicts get resolved. Neither key
  // collides with a staging binding.
  if (state.staging) {
    return state.inConflict ? ["conflict", "staging"] : ["staging"];
  }
  const chain: KeyContext[] = [];
  if (state.inConflict) {
    chain.push("conflict");
  }
  if (state.focus === "main") {
    chain.push(state.mainIsLog ? "log" : "main");
  } else {
    if (state.focus !== "status") {
      chain.push(state.focus);
    }
    chain.push("list");
  }
  chain.push("global");
  return chain;
}

export interface KeyHint {
  keys: string;
  label: string;
}

/** Footer hints derived from the active contexts (never hand-authored). */
export function footerHints(chain: KeyContext[]): KeyHint[] {
  const hints: KeyHint[] = [];
  const seenKeys = new Set<string>();
  for (const context of chain) {
    for (const binding of KEY_BINDINGS[context]) {
      if (binding.footer === false) {
        continue;
      }
      // A later (less specific) context never advertises a key a more specific
      // context already claimed — mirrors dispatch precedence exactly.
      const primaryKey = binding.keys.split("/")[0]!;
      if (seenKeys.has(primaryKey)) {
        continue;
      }
      seenKeys.add(primaryKey);
      for (const claimed of binding.claims ?? []) {
        seenKeys.add(claimed);
      }
      hints.push({ keys: binding.keys, label: binding.label });
    }
  }
  return hints;
}

/** Help modal sections, straight from the table. */
export const HELP_SECTIONS: Array<{ title: string; context: KeyContext }> = [
  { title: "Global", context: "global" },
  { title: "Panels (shared)", context: "list" },
  { title: "Files panel", context: "files" },
  { title: "Staging editor (enter on a file)", context: "staging" },
  { title: "Branches panel", context: "branches" },
  { title: "Commits panel (history editing)", context: "commits" },
  { title: "Branch log (enter on a branch)", context: "log" },
  { title: "Stash panel", context: "stash" },
  { title: "During conflicts", context: "conflict" },
  { title: "Diff view", context: "main" },
];
