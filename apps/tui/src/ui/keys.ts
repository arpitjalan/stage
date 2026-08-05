import type { KeyEvent } from "@opentui/core";
import { LAZYGIT_MAP } from "./lazygitKeys";

/** Where keyboard focus lives. Side panels share the "list" bindings. */
export type PanelId =
  | "status"
  | "files"
  | "worktrees"
  | "submodules"
  | "branches"
  | "remotes"
  | "tags"
  | "commits"
  | "reflog"
  | "stash"
  | "explorer"
  | "search";
export type FocusArea = PanelId | "main";

/**
 * The GIT WINDOW's jump slots, in order — position IS the jump digit (see
 * panelJumpTarget), and the array is also what Tab and h/l cycle. Not the panel
 * inventory, twice over: a slot can hold several tabbed panels (so `tags` is
 * absent, reachable through the branches slot), and the explorer slot is a
 * WINDOW of its own (E / <c-g>, its two tabs), not part of this stack —
 * cycling must not be able to leave the window it started in, and a digit must
 * not address a sidebar that replaces this one wholesale.
 * Adding an entry renumbers every later panel's key, so append rather than insert.
 */
export const PANEL_ORDER: PanelId[] = ["status", "files", "branches", "commits", "stash"];

/** Every panel, tabs included — the list to iterate when you mean "all of them". */
export const ALL_PANELS: PanelId[] = [
  "status",
  "files",
  "worktrees",
  "submodules",
  "branches",
  "remotes",
  "tags",
  "commits",
  "reflog",
  "stash",
  "explorer",
  "search",
];

/**
 * Panels that share one sidebar slot as tabs, keyed by the slot they render in
 * (lazygit's branches window: Local Branches / Remotes / Tags, cycled with [/]).
 * A slot's own id is its first tab. Only tabbed slots appear here.
 */
// Values exclude "status" (panels.ts's ListPanelId, inlined to keep this module
// free of a cycle): a tab has a list body, and PANEL_DEFS has no status entry.
export const PANEL_TABS: Partial<Record<PanelId, Array<Exclude<PanelId, "status">>>> = {
  files: ["files", "worktrees", "submodules"], // lazygit's files window + Submodules
  branches: ["branches", "remotes", "tags"], // lazygit's order: Local · Remotes · Tags
  commits: ["commits", "reflog"], // lazygit's commits window: Commits · Reflog
  // The non-git window's two halves: find by NAME (the tree's fuzzy filter) and
  // find by TEXT (live grep). Different questions, one place to ask them — ]/[
  // swaps without a trip back through the git panels.
  explorer: ["explorer", "search"],
};

/** The jump slot a panel renders in — itself, unless it is someone's tab. */
export function slotOf(id: PanelId): PanelId {
  for (const [slot, tabs] of Object.entries(PANEL_TABS)) {
    if (tabs?.some((tab) => tab === id)) {
      return slot as PanelId;
    }
  }
  return id;
}

/**
 * Binding contexts, dispatched most-specific-first (see contextChain). One
 * table drives dispatch, the footer hints, and the help modal, so what a key
 * does, what the footer says, and what help lists can never drift apart.
 */
export type KeyContext =
  | "conflict"
  | "staging"
  | "resolve"
  | "plan"
  | "filter"
  | "cmdlog"
  | "pbfiles"
  | "pbedit"
  | "log"
  | "references"
  | "review"
  | "noteEdit"
  | "main"
  | "mainSelect"
  | "mainSearch"
  | "status"
  | "files"
  | "worktrees"
  | "submodules"
  | "branches"
  | "remotes"
  | "tags"
  | "commits"
  | "reflog"
  | "stash"
  | "explorer"
  | "search"
  | "list"
  | "global";

// ── key specs ─────────────────────────────────────────────────────────────────

export type SpecialKeyName =
  | "enter"
  | "escape"
  | "space"
  | "tab"
  | "backspace"
  | "delete"
  | "up"
  | "down"
  | "left"
  | "right"
  | "pageup"
  | "pagedown"
  | "home"
  | "end";

/**
 * One concrete key, as data. Compiles to both the matcher and the display
 * string, so dispatch, footer, help, and config overrides can never disagree
 * about what a key is.
 */
export type KeySpec =
  | { char: string; ctrl?: boolean; shift?: boolean }
  | { special: SpecialKeyName; shift?: boolean; alt?: boolean };

const LOWER_LETTER = /^[a-z]$/;

/** Match one spec against a parsed terminal key event. */
export function matchKeySpec(spec: KeySpec, key: KeyEvent): boolean {
  if ("special" in spec) {
    // An alt-modified special (alt+↑/↓) demands the alt bit and rejects ctrl —
    // the alt fallback for ctrl+j/k on legacy terminals. Checked before the
    // exact/tolerant logic below, which never accounts for alt.
    if (spec.alt) {
      return (key.option === true || key.meta === true) && !key.ctrl && key.name === spec.special;
    }
    // tab and space pair with shifted twins as distinct bindings (tab/s-tab,
    // space/shift+space), so they — and any explicitly shifted spec — demand
    // exact modifiers. The rest match by name alone, tolerating stray modifier
    // bits (kitty's shift+enter, alt+esc), matching how the modal gates and the
    // pre-spec matchers behave.
    const exact = spec.shift === true || spec.special === "tab" || spec.special === "space";
    if (exact) {
      if (key.ctrl || key.meta || key.option) {
        return false;
      }
      if (Boolean(key.shift) !== (spec.shift === true)) {
        return false;
      }
    }
    switch (spec.special) {
      case "enter":
        return isEnterKey(key);
      case "escape":
        return isEscapeKey(key);
      case "space":
        return key.name === "space" || key.sequence === " ";
      default:
        return key.name === spec.special;
    }
  }
  if (key.meta || key.option) {
    return false;
  }
  if (spec.ctrl) {
    // Lowercased because kitty may report ctrl+SHIFT+<letter> as the SHIFTED
    // codepoint (`\x1b[82;6u` → name "R"), which would match no spec at all and
    // leave the binding silently dead on those terminals. Legacy encoding
    // cannot distinguish the two anyway (one control byte, no shift bit), so
    // treating them alike is what every other terminal already does.
    return key.ctrl === true && key.name.toLowerCase() === spec.char;
  }
  if (key.ctrl) {
    return false;
  }
  if (LOWER_LETTER.test(spec.char)) {
    if (spec.shift) {
      // Terminals report a shifted letter as lowercase `name` + shift, or as
      // the uppercase sequence.
      return (
        key.sequence === spec.char.toUpperCase() || (key.shift === true && key.name === spec.char)
      );
    }
    return !key.shift && (key.name === spec.char || key.sequence === spec.char);
  }
  // Digits and punctuation: the sequence is authoritative ("?" already needs
  // shift on most layouts, and shift+] produces a different sequence entirely).
  return key.sequence === spec.char;
}

const SPECIAL_LABELS: Record<SpecialKeyName, string> = {
  enter: "enter",
  escape: "esc",
  space: "space",
  tab: "tab",
  backspace: "bksp",
  delete: "del",
  up: "↑",
  down: "↓",
  left: "←",
  right: "→",
  pageup: "pgup",
  pagedown: "pgdn",
  home: "home",
  end: "end",
};

/** Human-readable form of one spec ("s", "S", "ctrl+s", "esc", "shift+tab"). */
function displayKeySpec(spec: KeySpec): string {
  if ("special" in spec) {
    if (spec.alt) {
      return `alt+${SPECIAL_LABELS[spec.special]}`;
    }
    return spec.shift ? `shift+${SPECIAL_LABELS[spec.special]}` : SPECIAL_LABELS[spec.special];
  }
  if (spec.ctrl) {
    return `ctrl+${spec.char}`;
  }
  return spec.shift ? spec.char.toUpperCase() : spec.char;
}

export interface KeyBinding {
  /** Stable action id the App maps to a handler, e.g. "files.stage". */
  id: string;
  /** Every key this binding matches; first is primary. Empty = disabled. */
  keys: KeySpec[];
  label: string;
  /**
   * Curated footer/help display for aliased pairs ("j/k", "</>"); omitted →
   * derived from the primary spec. Cleared when a config override replaces
   * `keys`, so the footer always tells the truth about the effective keys.
   */
  display?: string;
  /** false = help-only (footer stays short). Default true. */
  footer?: boolean;
  /** false = omit from the help modal too (hidden twins like "k" of "j/k"). */
  help?: boolean;
}

/** True when any of the binding's specs matches the event. */
export function matchesKey(binding: KeyBinding, key: KeyEvent): boolean {
  return binding.keys.some((spec) => matchKeySpec(spec, key));
}

/** The string the footer/help shows for this binding ("" when disabled). */
export function bindingDisplay(binding: KeyBinding): string {
  if (binding.display !== undefined) {
    return binding.display;
  }
  const primary = binding.keys[0];
  return primary ? displayKeySpec(primary) : "";
}

// ── spec shorthands (table construction only) ─────────────────────────────────

const ch = (char: string): KeySpec => ({ char });
const sh = (char: string): KeySpec => ({ char, shift: true });
const ctrl = (char: string): KeySpec => ({ char, ctrl: true });
const sp = (special: SpecialKeyName, shift?: boolean): KeySpec =>
  shift ? { special, shift } : { special };
// alt+special only (no alt+letter: option+letter types unicode on macOS
// without option-as-meta — a dead or dangerous binding, mirroring CTRL_ALIASED).
const alt = (special: SpecialKeyName): KeySpec => ({ special, alt: true });

const DOWN = [ch("j"), sp("down")];
const UP = [ch("k"), sp("up")];
// lazygit's top/bottom, not vim's g/G — which frees `g` for reset in the panels
// that have one, exactly as lazygit binds it. Punctuation matches on `sequence`
// (see matchKeySpec), so shift+comma needs no special handling.
const FIRST = [ch("<"), sp("home")];
const LAST = [ch(">"), sp("end")];
const BACK = [sp("escape"), ch("h"), sp("left")];
const PAGE_DOWN = [sp("pagedown"), ch("f"), sp("space")];
const PAGE_UP = [sp("pageup"), ch("b"), sp("space", true)];
const JUMP_DIGITS = PANEL_ORDER.map((_, index) => ch(String(index + 1)));

/**
 * lazygit's tab keys, spread into EVERY context sharing a tabbed slot so the
 * rows are reachable from whichever tab is up. The `branches.` id is
 * historical (branches was the first tabbed slot) and kept so existing config
 * overrides survive; it now also serves the files slot. One id per direction
 * across all copies: a config override rewrites them in lockstep (see
 * setKeyOverrides). No collision with staging's ]/[ hunk keys — that context
 * dispatches alone.
 */
const TAB_ROWS: KeyBinding[] = [
  { id: "branches.nextTab", keys: [ch("]")], label: "tab", display: "]/[" },
  { id: "branches.prevTab", keys: [ch("[")], label: "prev tab", footer: false, help: false },
];

/**
 * lazygit's universal nextScreenMode/prevScreenMode (+ and _), spread into the
 * global context AND into every isolated mode that leaves the panes on screen —
 * those swallow their whole chain, so they need their own copy or the keys go
 * dead exactly where the extra room is worth most (the staging editor). The
 * focused command log is in for the same reason, and because lazygit's own +
 * works with its extras panel focused (probed on 0.58.1). ONLY the text inputs
 * (filter, mainSearch, noteEdit) are excluded: printable keys belong to the
 * input.
 *
 * A FACTORY, not a shared const like TAB_ROWS: applyKeyTable assigns through to
 * `binding.keys`, so one object spread into eight contexts would let a config
 * override outlive its own removal (a module-level row is not rebuilt by
 * buildKeyBindings). Fresh objects per context keep the documented
 * "each call starts from defaults" contract.
 */
function screenModeRows(): KeyBinding[] {
  return [
    // display names BOTH keys (the p/P, n/N idiom): the reverse row is
    // help:false, and a user who only learns `+` has no advertised way back
    // out of a full-screen panel.
    {
      id: "global.nextScreenMode",
      keys: [ch("+")],
      label: "screen mode",
      display: "+/_",
      footer: false,
    },
    {
      id: "global.prevScreenMode",
      keys: [ch("_")],
      label: "prev screen mode",
      footer: false,
      help: false,
    },
  ];
}

// lazygit's Universal.NewWorktree (w), spread into every ref-bearing context —
// same one-id shape as TAB_ROWS so a config override moves all copies. The
// handler dispatches on focus (the ref comes from the focused panel). No
// collision with files.commitNoHooks' w: different context chains.
const WORKTREE_FROM_REF_ROW: KeyBinding = {
  id: "worktrees.newFromRef",
  keys: [ch("w")],
  label: "new worktree",
  footer: false,
};

// lazygit's diffing menu (W and <c-e>, both its keys): mark a ref, then every
// ref selection diffs against it. Same one-id spread shape as the row above;
// the handler reads the focused panel's selection.
const DIFFING_MENU_ROW: KeyBinding = {
  id: "diff.menu",
  keys: [sh("w"), ctrl("e")],
  label: "diff against",
  display: "W",
  footer: false,
};

// lazygit's C, in files AND staging (files_controller.go:82 +
// staging_controller.go:102): commit through $EDITOR rather than the modal —
// the only path where commit.template and the prepare-commit-msg hook's output
// are visible before committing. Shift+c, so `conflict`'s own C (continue)
// still wins mid-operation by chain order.
const COMMIT_EDITOR_ROW: KeyBinding = {
  id: "files.commitEditor",
  keys: [sh("c")],
  label: "commit w/ editor",
  footer: false,
};

// lazygit's universal <c-t>: hand the selection to `git difftool`. Spread
// under ONE id like DIFFING_MENU_ROW (its sibling — difftool reads the same
// marked ref), into the panels lazygit binds it in: files, commits, branches,
// remote branches, tags, plus reflog, our stand-in for its sub-commits
// context. The shell's handler reads the focused panel.
const DIFFTOOL_ROW: KeyBinding = {
  id: "diff.tool",
  keys: [ctrl("t")],
  label: "difftool",
  footer: false,
};

// The cherry-pick copy buffer's reset (ctrl+r): clear the buffer entirely.
// lazygit's -/= (its Files section; we bind them in BOTH tree panels). ONE id
// per verb, spread like TAB_ROWS: a config override that moves "collapse all"
// must move it in every tree, not just the one the user was looking at. The
// shell's handler dispatches on the focused panel. Both are no-ops where no
// folds exist — flat mode, and under a `/` query, which flattens the rows.
const TREE_FOLD_ROWS: KeyBinding[] = [
  { id: "list.collapseAll", keys: [ch("-")], label: "collapse all", footer: false },
  { id: "list.expandAll", keys: [ch("=")], label: "expand all", footer: false },
];

// Spread into the three copy-source contexts (commits, log, reflog) under one
// id so a config override moves every copy — the TAB_ROWS/DIFFING_MENU_ROW shape.
const RESET_PICK_ROW: KeyBinding = {
  id: "commits.resetPick",
  keys: [ctrl("r")],
  label: "reset picks",
  footer: false,
};

// ── the table ─────────────────────────────────────────────────────────────────

function buildKeyBindings(): Record<KeyContext, KeyBinding[]> {
  return {
    // lazygit's createRebaseOptionsMenu, exactly: continue / abort / skip live
    // INSIDE the menu as item shortcuts (c/a/s), never as bare keys. That is
    // the whole point — no panel verb changes meaning when an operation pauses.
    // Stage used to bind C/s/x directly, which made `s` mean "stash all" in a
    // clean tree and "skip a commit" in a paused one, on the same finger.
    // This copy exists so the menu stays reachable from the isolated modes
    // (staging, resolve, the patch panes) while paused; the `global` row below
    // serves the panels and reports "not merging or rebasing" when idle.
    conflict: [{ id: "op.menu", keys: [ch("m")], label: "merge/rebase options" }],

    // The rebase-plan editor (i on a commit): build a plan in memory — reorder,
    // retag, capture reword messages — then execute as ONE rebase. Isolated
    // like staging; nothing touches the repo until execute (so no conflict
    // context sits above it — a plan can only open when nothing is paused).
    plan: [
      { id: "plan.execute", keys: [sp("enter")], label: "execute", display: "enter" },
      { id: "plan.cancel", keys: [sp("escape")], label: "cancel" },
      { id: "plan.pick", keys: [ch("p")], label: "pick" },
      { id: "plan.reword", keys: [ch("r")], label: "reword" },
      { id: "plan.edit", keys: [ch("e")], label: "edit" },
      { id: "plan.squash", keys: [ch("s")], label: "squash" },
      { id: "plan.fixup", keys: [ch("f")], label: "fixup" },
      { id: "plan.drop", keys: [ch("d")], label: "drop" },
      { id: "plan.moveDown", keys: [sh("j")], label: "move", display: "J/K" },
      { id: "plan.moveUp", keys: [sh("k")], label: "move up", footer: false, help: false },
      { id: "plan.down", keys: DOWN, label: "nav", display: "j/k" },
      { id: "plan.up", keys: UP, label: "up", footer: false, help: false },
      { id: "plan.first", keys: FIRST, label: "first/last", display: "</>", footer: false },
      { id: "plan.last", keys: LAST, label: "last", footer: false, help: false },
      ...screenModeRows(),
      { id: "global.help", keys: [ch("?")], label: "help", footer: false },
      { id: "global.quit", keys: [ch("q"), ctrl("c")], label: "quit", footer: false, help: false },
    ],

    // The conflict RESOLVE mode (enter on a conflicted file): pick a side per
    // conflict block. Isolated like staging; C/x stay reachable mid-conflict.
    resolve: [
      { id: "resolve.back", keys: [sp("escape")], label: "back" },
      { id: "resolve.pick", keys: [sp("space")], label: "take side" },
      { id: "resolve.both", keys: [ch("b")], label: "take both" },
      // j/k flip which side of the current conflict is highlighted (there
      // are exactly two, so both directions toggle) — lazygit's up/down.
      {
        id: "resolve.side",
        keys: [ch("j"), ch("k"), sp("down"), sp("up")],
        label: "switch side",
        display: "j/k",
      },
      // h/l move between conflicts — lazygit's left/right.
      { id: "resolve.next", keys: [ch("l"), sp("right")], label: "conflict", display: "h/l" },
      {
        id: "resolve.prev",
        keys: [ch("h"), sp("left")],
        label: "prev conflict",
        footer: false,
        help: false,
      },
      { id: "resolve.undo", keys: [ch("z")], label: "undo pick" },
      ...screenModeRows(),
      { id: "global.help", keys: [ch("?")], label: "help", footer: false },
      { id: "global.quit", keys: [ch("q"), ctrl("c")], label: "quit", footer: false, help: false },
    ],

    // The whole chain while a filter input is focused: printable keys belong
    // to the input, so nothing else may be reachable (same isolation idea as
    // staging) and the footer shows exactly what works.
    filter: [
      { id: "filter.apply", keys: [sp("enter")], label: "apply" },
      { id: "filter.clear", keys: [sp("escape")], label: "clear" },
      // Backspacing past an empty query dismisses the input (handler no-ops
      // while text remains — the input consumes the deletion); conditional, so
      // it stays out of the footer/help.
      {
        id: "filter.dismiss",
        keys: [sp("backspace"), sp("delete")],
        label: "close",
        footer: false,
        help: false,
      },
      { id: "global.quit", keys: [ctrl("c")], label: "quit", footer: false, help: false },
    ],

    staging: [
      { id: "staging.back", keys: BACK, label: "back", display: "esc" },
      { id: "staging.apply", keys: [sp("space")], label: "stage/unstage" },
      { id: "staging.discard", keys: [ch("d")], label: "discard" },
      { id: "staging.side", keys: [sp("tab")], label: "other side" },
      { id: "staging.select", keys: [ch("v")], label: "select" },
      { id: "staging.selectHunk", keys: [ch("a")], label: "select hunk", footer: false },
      { id: "staging.nextHunk", keys: [ch("]"), sh("j")], label: "hunk", display: "]/[" },
      {
        id: "staging.prevHunk",
        keys: [ch("["), sh("k")],
        label: "prev hunk",
        footer: false,
        help: false,
      },
      { id: "staging.down", keys: DOWN, label: "move", display: "j/k" },
      { id: "staging.up", keys: UP, label: "up", footer: false, help: false },
      {
        id: "staging.halfDown",
        keys: [ctrl("d")],
        label: "half page",
        display: "ctrl+d/u",
        footer: false,
      },
      { id: "staging.halfUp", keys: [ctrl("u")], label: "half up", footer: false, help: false },
      {
        id: "staging.pageDown",
        keys: PAGE_DOWN,
        label: "page",
        display: "f/b",
        footer: false,
      },
      { id: "staging.pageUp", keys: PAGE_UP, label: "page up", footer: false, help: false },
      { id: "staging.first", keys: FIRST, label: "first/last", display: "</>", footer: false },
      { id: "staging.last", keys: LAST, label: "last", footer: false, help: false },
      { id: "staging.yank", keys: [ctrl("o")], label: "yank selection", footer: false },
      // lazygit's staging-view e: the editor at the CURSOR's line.
      { id: "staging.edit", keys: [ch("e")], label: "edit at line", footer: false },
      { id: "staging.commit", keys: [ch("c")], label: "commit" },
      COMMIT_EDITOR_ROW,
      // Code-nav (w/W) only lives on the main-pane read view. Staging is isolated
      // from main, so a bare press was a silent no-op — claim the keys and notice
      // instead. footer:false (press-to-notice, not a permanent hint); help lists
      // it so ? documents the gap.
      {
        id: "staging.codeNavUnavailable",
        keys: [ch("w"), sh("w")],
        label: "code nav (read view only)",
        display: "w",
        footer: false,
      },
      ...screenModeRows(),
      // Staging is deliberately isolated from the global context (contextChain);
      // only help and force-quit reach through, mirroring the pre-table behavior.
      { id: "global.help", keys: [ch("?")], label: "help" },
      { id: "global.quit", keys: [ch("q"), ctrl("c")], label: "quit", footer: false },
    ],

    // Custom patch builder, file picker (ctrl+p on a commit). Isolated like
    // staging; C/x stay reachable if a verb's replay paused on conflicts.
    pbfiles: [
      { id: "pbfiles.back", keys: [sp("escape")], label: "back (patch kept)" },
      { id: "pbfiles.toggle", keys: [sp("space")], label: "toggle file" },
      { id: "pbfiles.open", keys: [sp("enter")], label: "select lines" },
      { id: "pbfiles.options", keys: [ctrl("p")], label: "patch options" },
      { id: "pbfiles.down", keys: DOWN, label: "navigate", display: "j/k" },
      { id: "pbfiles.up", keys: UP, label: "up", footer: false, help: false },
      { id: "pbfiles.first", keys: FIRST, label: "first/last", display: "</>", footer: false },
      { id: "pbfiles.last", keys: LAST, label: "last", footer: false, help: false },
      ...screenModeRows(),
      { id: "global.help", keys: [ch("?")], label: "help", footer: false },
      { id: "global.quit", keys: [ch("q"), ctrl("c")], label: "quit", footer: false, help: false },
    ],

    // Custom patch builder, line selection (enter on a picker file). The
    // staging editor's nav plus space = toggle into the patch.
    pbedit: [
      { id: "pbedit.back", keys: [sp("escape")], label: "back to files" },
      { id: "pbedit.toggle", keys: [sp("space")], label: "toggle lines" },
      { id: "pbedit.select", keys: [ch("v")], label: "select" },
      { id: "pbedit.options", keys: [ctrl("p")], label: "patch options" },
      { id: "pbedit.nextHunk", keys: [ch("]"), sh("j")], label: "hunk", display: "]/[" },
      {
        id: "pbedit.prevHunk",
        keys: [ch("["), sh("k")],
        label: "prev hunk",
        footer: false,
        help: false,
      },
      { id: "pbedit.down", keys: DOWN, label: "move", display: "j/k" },
      { id: "pbedit.up", keys: UP, label: "up", footer: false, help: false },
      { id: "pbedit.first", keys: FIRST, label: "first/last", display: "</>", footer: false },
      { id: "pbedit.last", keys: LAST, label: "last", footer: false, help: false },
      ...screenModeRows(),
      { id: "global.help", keys: [ch("?")], label: "help", footer: false },
      { id: "global.quit", keys: [ch("q"), ctrl("c")], label: "quit", footer: false, help: false },
    ],

    // The focused command-log strip (@ → focus): scroll history, esc back.
    // Isolated like staging; C/x stay reachable while an operation is paused.
    cmdlog: [
      { id: "cmdlog.back", keys: [sp("escape")], label: "back" },
      { id: "cmdlog.down", keys: DOWN, label: "scroll", display: "j/k" },
      { id: "cmdlog.up", keys: UP, label: "up", footer: false, help: false },
      { id: "cmdlog.halfDown", keys: [ch("d"), ctrl("d")], label: "half page", display: "d/u" },
      {
        id: "cmdlog.halfUp",
        keys: [ch("u"), ctrl("u")],
        label: "half up",
        footer: false,
        help: false,
      },
      { id: "cmdlog.first", keys: FIRST, label: "top/bottom", display: "</>" },
      { id: "cmdlog.last", keys: LAST, label: "bottom", footer: false, help: false },
      ...screenModeRows(),
      { id: "global.help", keys: [ch("?")], label: "help", footer: false },
      { id: "global.quit", keys: [ch("q"), ctrl("c")], label: "quit", footer: false, help: false },
    ],

    log: [
      { id: "log.pick", keys: [sp("space")], label: "cherry-pick" },
      // Toggle the cursor commit into the cherry-pick copy buffer (lazygit's C).
      { id: "log.copyPick", keys: [sh("c")], label: "copy pick" },
      RESET_PICK_ROW,
      // `b` like the other lens contexts. No collision with main.pageUp's b:
      // the log context replaces `main` in the chain, and it has no page keys.
      { id: "log.tree", keys: [sh("u")], label: "browse tree" },
      { id: "log.down", keys: DOWN, label: "move", display: "j/k" },
      { id: "log.up", keys: UP, label: "up", footer: false, help: false },
      { id: "log.first", keys: FIRST, label: "first/last", display: "</>", footer: false },
      { id: "log.last", keys: LAST, label: "last", footer: false, help: false },
      { id: "log.back", keys: BACK, label: "back", display: "esc" },
    ],

    // The references results list (r on an identifier): a cursor over hit rows,
    // cloned from the log context. RETURN jumps (not space — enter is the pick);
    // esc closes back to the origin file view.
    references: [
      { id: "references.pick", keys: [sp("enter")], label: "go to reference", display: "enter" },
      { id: "references.down", keys: DOWN, label: "move", display: "j/k" },
      { id: "references.up", keys: UP, label: "up", footer: false, help: false },
      {
        id: "references.first",
        keys: FIRST,
        label: "first/last",
        display: "</>",
        footer: false,
      },
      { id: "references.last", keys: LAST, label: "last", footer: false, help: false },
      { id: "references.back", keys: BACK, label: "back", display: "esc" },
    ],

    // The review-comment list (# anywhere): the reviewer's own notes, not a
    // git view. Cloned from references, plus the verbs a note needs — copy the
    // whole review out, edit or delete one.
    review: [
      { id: "review.pick", keys: [sp("enter")], label: "go to line", display: "enter" },
      { id: "review.copy", keys: [ch("y")], label: "copy review" },
      // Only bound when stage runs inside an agent host — herdr or cmux,
      // detected from the environment (main.tsx calls setBindingAvailability);
      // elsewhere the row exists with no keys, so nothing advertises or
      // dispatches it.
      { id: "review.send", keys: [ch("s")], label: "send to agent" },
      { id: "review.edit", keys: [ch("e")], label: "edit" },
      { id: "review.delete", keys: [ch("d")], label: "delete" },
      { id: "review.down", keys: DOWN, label: "move", display: "j/k" },
      { id: "review.up", keys: UP, label: "up", footer: false, help: false },
      { id: "review.first", keys: FIRST, label: "first/last", display: "</>", footer: false },
      { id: "review.last", keys: LAST, label: "last", footer: false, help: false },
      { id: "review.back", keys: BACK, label: "back", display: "esc" },
    ],

    // The inline review composer. Isolated like the filter input: the focused
    // textarea owns every printable key, so only save/cancel/quit exist here
    // and no stray keystroke can reach a panel verb while you type.
    noteEdit: [
      { id: "noteEdit.save", keys: [ctrl("s")], label: "save comment", display: "ctrl+s" },
      { id: "noteEdit.cancel", keys: [sp("escape")], label: "cancel" },
      { id: "global.quit", keys: [ctrl("c")], label: "quit", footer: false, help: false },
    ],

    main: [
      { id: "main.back", keys: BACK, label: "back", display: "esc" },
      { id: "main.down", keys: DOWN, label: "scroll", display: "j/k" },
      { id: "main.up", keys: UP, label: "up", footer: false, help: false },
      { id: "main.halfDown", keys: [ch("d"), ctrl("d")], label: "half page", display: "d/u" },
      {
        id: "main.halfUp",
        keys: [ch("u"), ctrl("u")],
        label: "half up",
        footer: false,
        help: false,
      },
      { id: "main.pageDown", keys: PAGE_DOWN, label: "page", display: "space/b" },
      { id: "main.pageUp", keys: PAGE_UP, label: "page up", footer: false, help: false },
      { id: "main.first", keys: FIRST, label: "top/bottom", display: "</>" },
      { id: "main.last", keys: LAST, label: "bottom", footer: false, help: false },
      // The full-diff escape hatch: when THIS view was cut at the display budget
      // (MAX_DIFF_VIEW_LINES), rebuild it with the circuit-breaker ceiling.
      // M ("more rows"), free in the whole diff-view chain (main + global, whose
      // only shifted letters are A/R/F/Z); it held `+` until screen modes took
      // that key back for lazygit parity. footer:false — the row is a no-op
      // unless the view is truncated, so the TRUNCATION BANNER (which names this
      // key from the table) carries the discoverability; an always-on footer
      // hint would overstate what works.
      { id: "main.fullDiff", keys: [sh("m")], label: "full diff", footer: false },
      // Select mode's entry: only file views are eligible (a notice explains
      // elsewhere), so footer:false — the footer must not advertise a key
      // that no-ops on commit/branch diffs. The help modal carries it.
      { id: "main.select", keys: [ch("v")], label: "select lines", footer: false },
      // In-view content search (/ n N). footer:false — a search only exists on
      // eligible stack diff/commit/file views, and n/N no-op with no committed
      // query; the STRIP carries discoverability (the main.fullDiff precedent).
      { id: "main.search", keys: [ch("/")], label: "search in view", footer: false },
      {
        id: "main.nextMatch",
        keys: [ch("n")],
        label: "next/prev match",
        display: "n/N",
        footer: false,
      },
      { id: "main.prevMatch", keys: [sh("n")], label: "prev match", footer: false, help: false },
      // Code navigation (LSP go-to-definition) over an eligible worktree file
      // view — no new mode (the view IS the nav surface), so the keys live
      // here in `main`, reusing the prefix so keys.test needs no regex edit.
      // All footer:false — they only work on eligible views (the footer must
      // not lie); the help modal carries discoverability. w mirrors the
      // table's own n/N idiom; ctrl+o is vim's jump-list back (o is not
      // CTRL_ALIASED).
      {
        id: "main.identNext",
        keys: [ch("w")],
        label: "next identifier",
        display: "w/W",
        footer: false,
      },
      {
        id: "main.identPrev",
        keys: [sh("w")],
        label: "prev identifier",
        footer: false,
        help: false,
      },
      { id: "main.gotoDef", keys: [ch("g")], label: "go to definition", footer: false },
      { id: "main.symbols", keys: [ch("s")], label: "jump to symbol", footer: false },
      // References: r opens the results list (a new `references` context). Free
      // in main+log (the other ch("r") rows live in plan/branches/commits);
      // global.refresh is sh("r"), a distinct spec.
      { id: "main.references", keys: [ch("r")], label: "references", footer: false },
      // K is vim's hover key and is free in the main+global chain (the other
      // sh("k") rows live in plan/list, neither of which precedes main).
      { id: "main.hover", keys: [sh("k")], label: "hover", footer: false },
      // shift+tab, pairing with jumpForward's tab below. It was vim's <c-o>
      // (and <c-i>/tab forward, which stays), but lazygit spends <c-o> on
      // copy-to-clipboard in every view — a lazygit key may not carry a
      // stage-only action, so the PAIR moved to the arrow-free symmetry
      // instead. Shadows global.prevPanel in the main pane exactly as
      // jumpForward already shadows nextPanel there.
      { id: "main.jumpBack", keys: [sp("tab", true)], label: "jump back", footer: false },
      // Vim's jump-forward. BOTH specs are required: a legacy terminal sends
      // byte 0x09 for ctrl+i (indistinguishable from tab, caught by sp("tab")),
      // while a kitty-protocol terminal reports ctrl+i DISTINCTLY (caught by
      // ctrl("i")) — the commits.moveUp ctrl+k / alt+↑ pairing precedent. This
      // deliberately SHADOWS global.nextPanel while the main pane is focused
      // (main precedes global in contextChain); esc/h and the 1-5 digit jumps
      // still leave the pane, and every other context keeps tab = next panel.
      // CTRL_ALIASED gates only the CONFIG notation parser, so a user cannot
      // rebind to <c-i> — the table may still carry it.
      {
        id: "main.jumpForward",
        keys: [sp("tab"), ctrl("i")],
        label: "jump forward",
        display: "tab",
        footer: false,
      },
    ],

    // The main pane's select mode (v in a file view): a line cursor over the
    // read view, staging's v/j/k/y muscle memory, yank as the only verb.
    // Isolated like staging; help and force-quit reach through.
    mainSelect: [
      // Deliberately NOT `q`, unlike staging.back: this mode's product is
      // UNSAVED in-memory review comments, and `q` quits everywhere else in
      // the app. One keystroke outside the mode it would throw the review
      // away, so the two meanings must not sit next to each other. `q` is
      // simply inert here — the isolated chain means global.quit (ctrl+c
      // only, below) can't claim it either.
      { id: "mainSelect.back", keys: BACK, label: "back", display: "esc" },
      { id: "mainSelect.select", keys: [ch("v")], label: "anchor" },
      { id: "mainSelect.yank", keys: [ctrl("o")], label: "yank" },
      // c is free here: mainSelect is isolated, so global's c (commit) never
      // reaches it.
      { id: "mainSelect.comment", keys: [ch("c")], label: "comment" },
      // The review list, reachable WITHOUT leaving the mode: the isolated
      // chain means the global row can't reach here, so it is repeated (the
      // global.help idiom). Opening the mask replaces the main content, which
      // force-exits the mode by design — the cursor has nothing to point at
      // while the list covers the pane, and closing the list restores the
      // scroll position so `v` lands back where you were reading.
      { id: "global.review", keys: [ch("#")], label: "review comments", footer: false },
      { id: "mainSelect.down", keys: DOWN, label: "move", display: "j/k" },
      { id: "mainSelect.up", keys: UP, label: "up", footer: false, help: false },
      // Split only: a stack row is one line, so the key is inert there and the
      // footer must not claim it (the main.select / main.search / code-nav
      // precedent — a hint that overstates what works). Help carries the
      // discoverability. tab is free here because the chain is isolated, and it
      // mirrors staging.side, which is the same gesture on the other editor.
      { id: "mainSelect.otherSide", keys: [sp("tab")], label: "other side", footer: false },
      {
        id: "mainSelect.halfDown",
        keys: [ctrl("d")],
        label: "half page",
        display: "ctrl+d/u",
        footer: false,
      },
      { id: "mainSelect.halfUp", keys: [ctrl("u")], label: "half up", footer: false, help: false },
      { id: "mainSelect.pageDown", keys: PAGE_DOWN, label: "page", display: "f/b", footer: false },
      { id: "mainSelect.pageUp", keys: PAGE_UP, label: "page up", footer: false, help: false },
      { id: "mainSelect.first", keys: FIRST, label: "first/last", display: "</>", footer: false },
      { id: "mainSelect.last", keys: LAST, label: "last", footer: false, help: false },
      ...screenModeRows(),
      { id: "global.help", keys: [ch("?")], label: "help", footer: false },
      { id: "global.quit", keys: [ctrl("c")], label: "quit", footer: false, help: false },
    ],

    // The main pane's search input (/ in a diff): printable keys belong to the
    // strip input, so the chain isolates like the panel filter. esc cancels the
    // input back to any committed query (peeling continues in main.back).
    mainSearch: [
      { id: "mainSearch.apply", keys: [sp("enter")], label: "jump" },
      { id: "mainSearch.clear", keys: [sp("escape")], label: "cancel" },
      // Backspacing past an empty query closes the search (handler no-ops while
      // text remains — the input consumes the deletion); the filter.dismiss idiom.
      {
        id: "mainSearch.dismiss",
        keys: [sp("backspace"), sp("delete")],
        label: "close",
        footer: false,
        help: false,
      },
      { id: "global.quit", keys: [ctrl("c")], label: "quit", footer: false, help: false },
    ],

    // The Status panel exists as a context only for this one row (its other
    // keys are the generic list ones): lazygit binds its recent-repos menu to
    // Enter here as well as to <c-r> (status_controller.go). Enter therefore
    // SHADOWS list.open's "focus diff" while status is focused — the
    // commits.createFixup-over-global.grep idiom.
    status: [
      // footer: true, unlike the global <c-r> row — advertising the switcher
      // is the whole point of the second entry point.
      { id: "status.recentRepos", keys: [sp("enter")], label: "recent repos" },
    ],

    files: [
      { id: "files.stage", keys: [sp("space")], label: "stage/unstage" },
      { id: "files.stageAll", keys: [ch("a")], label: "toggle all" },
      { id: "files.discard", keys: [ch("d")], label: "discard" },
      { id: "files.stash", keys: [ch("s")], label: "stash" },
      { id: "files.editHunks", keys: [sp("enter")], label: "edit hunks" },
      // The FOOTER label is rewritten live to name the cycle's next state;
      // this static label is what the help modal shows, so it must describe
      // the whole 3-state cycle, not one transition.
      // <c-v>, not v: v is lazygit's range-select, and this row shadowed
      // list.rangeToggle here — the one panel whose registry entry has
      // rangeSelect: true, so the anchor was unreachable while J/K extended.
      { id: "files.viewFile", keys: [ctrl("v")], label: "cycle file view" },
      // lazygit's toggle key. Enter doubles as expand/collapse on directory
      // rows (the shell branches on the selected row's kind).
      { id: "files.toggleTree", keys: [ch("`")], label: "tree view", footer: false },
      ...TREE_FOLD_ROWS,
      // lazygit's o/e split: o = the OS opener (background), e = the editor.
      { id: "files.open", keys: [ch("o")], label: "open", footer: false },
      { id: "files.edit", keys: [ch("e")], label: "edit", footer: false },
      // lazygit's i: append to .gitignore / .git/info/exclude via a menu.
      { id: "files.ignore", keys: [ch("i")], label: "ignore", footer: false },
      // lazygit's w: a WIP commit — prefilled "WIP", hooks skipped.
      { id: "files.commitNoHooks", keys: [ch("w")], label: "commit w/o hooks", footer: false },
      // lazygit's files-panel f: fetch all remotes (moved from branches,
      // whose f is fast-forward now — both are lazygit's own layout).
      { id: "files.fetch", keys: [ch("f")], label: "fetch", footer: false },
      // lazygit's files-panel r. It ships this AND the global R; the watcher
      // makes both nearly vestigial, but the reflex is worth serving.
      { id: "files.refresh", keys: [ch("r")], label: "refresh", footer: false },
      // lazygit's <c-f>: blame the staged changes to find which commit they
      // belong to, and jump the commits panel there. Bound in files AND
      // commits (one id — a config override moves both).
      { id: "commits.findFixupBase", keys: [ctrl("f")], label: "find fixup base", footer: false },
      // lazygit's S: the stash-variant menu; plain s stays the quick
      // include-untracked stash.
      { id: "files.stashMenu", keys: [sh("s")], label: "stash options", footer: false },
      // The whole-tree discard/reset menu, mirroring d = discard one file (the
      // s/S stash pairing); every pick is a requireYes confirm with a dry-run
      // file preview.
      { id: "files.discardMenu", keys: [sh("d")], label: "discard options", footer: false },
      // lazygit's <c-s> on a file: scope the commits log to this row's path
      // directly (no prompt) and focus the commits panel. Same id family as
      // commits.filterPath but a distinct cross-domain handler in the shell.
      { id: "files.filterPath", keys: [ctrl("s")], label: "filter log by file", footer: false },
      // lazygit's <c-b> (Files.OpenStatusFilter): narrow the panel to one
      // status class. A radio MENU rather than a cycle — five states are not
      // guessable from one keypress, and the menu names them all at once.
      { id: "files.statusFilter", keys: [ctrl("b")], label: "filter by status", footer: false },
      DIFFTOOL_ROW,
      COMMIT_EDITOR_ROW,
      ...TAB_ROWS,
    ],

    // Shares the files slot as a tab (lazygit's files window). Space switches
    // (the checkout gesture); enter stays list.open — lazygit binds BOTH to
    // switch, but its main pane is a static card while ours is a browsable
    // log, so enter keeps its everywhere-else meaning (Niko's call).
    worktrees: [
      { id: "worktrees.switch", keys: [sp("space")], label: "switch" },
      { id: "worktrees.new", keys: [ch("n")], label: "new" },
      { id: "worktrees.delete", keys: [ch("d")], label: "remove" },
      { id: "worktrees.open", keys: [ch("o")], label: "open in editor" },
      ...TAB_ROWS,
    ],

    // Shares the files slot as a third tab (lazygit's submodules window).
    // space enters the submodule (a repo-stack descent — esc pops back);
    // enter keeps the generic focus-main, and `y` the generic list.yank of
    // the registry's yankText (the submodule name).
    submodules: [
      // lazygit binds BOTH to the same handler (submodules_controller.go:40 and
      // :51 — GoInto and Select), so carrying both is its map, not an alias.
      { id: "submodules.enter", keys: [sp("space"), sp("enter")], label: "enter" },
      { id: "submodules.update", keys: [ch("u")], label: "update" },
      { id: "submodules.init", keys: [ch("i")], label: "init" },
      { id: "submodules.remove", keys: [ch("d")], label: "remove" },
      { id: "submodules.add", keys: [ch("n")], label: "add" },
      { id: "submodules.editUrl", keys: [ch("e")], label: "edit url" },
      { id: "submodules.bulk", keys: [ch("b")], label: "bulk actions" },
      ...TAB_ROWS,
    ],

    branches: [
      { id: "branches.checkout", keys: [sp("space")], label: "checkout" },
      // Type a branch/tag/ref to check out (fuzzy typeahead). DELIBERATE SHADOW:
      // c shadows global.commit while this panel is focused — commit stays
      // reachable from every other panel (the reflog.cherryPick c precedent).
      { id: "branches.checkoutByName", keys: [ch("c")], label: "checkout by name", footer: false },
      // Force-checkout the SELECTED branch, discarding local changes. lazygit's
      // F; nothing global claims it since grep moved to <c-g>.
      { id: "branches.forceCheckout", keys: [sh("f")], label: "force checkout", footer: false },
      // The revision lens: the explorer pinned to this branch's tree. `U` in
      // every lens context (commits, reflog, log too) — a lens key that moves
      // per panel would be worse. It reads as nothing, which is the price:
      // lazygit spends every lowercase letter, and `b` (the old key, and the
      // mnemonic one) is RESERVED for bisect, which lazygit binds in the
      // commits panel and stage intends to build. The near-misses all failed:
      // B is mark-base-for-rebase in both tools, <c-b> is tmux's prefix, and
      // ~ / ^ are dead keys on French, German, Spanish and Portuguese layouts.
      { id: "branches.tree", keys: [sh("u")], label: "browse tree" },
      { id: "branches.new", keys: [ch("n")], label: "new" },
      { id: "branches.delete", keys: [ch("d")], label: "delete" },
      // Shadows global.refresh (R) while this panel is focused — the same
      // collision lazygit ships (its branches R rename over its global R refresh).
      { id: "branches.rename", keys: [sh("r")], label: "rename" },
      // lazygit's M. Lowercase m is deliberately left free for the paused-op
      // menu, so merge's key can't change meaning mid-rebase.
      { id: "branches.merge", keys: [sh("m")], label: "merge" },
      // lazygit's binding: open the rebase menu (simple / interactive / onto
      // base branch) for the checked-out branch against the selected one.
      { id: "branches.rebase", keys: [ch("r")], label: "rebase" },
      { id: "branches.pull", keys: [ch("p")], label: "pull/push", display: "p/P" },
      { id: "branches.push", keys: [sh("p")], label: "push", footer: false, help: false },
      // lazygit's u: the upstream-options menu for the SELECTED branch. Its
      // other items (view divergence, upstream reset/rebase) are keys stage
      // already binds, so the menu carries set/unset only.
      { id: "branches.setUpstream", keys: [ch("u")], label: "upstream", footer: false },
      // lazygit's N: rescue unpushed commits onto a new branch (the current
      // branch rewinds to its upstream). Operates on the CHECKED-OUT branch.
      {
        id: "branches.moveToNewBranch",
        keys: [sh("n")],
        label: "move to new branch",
        footer: false,
      },
      // lazygit's branches f: fast-forward the SELECTED branch without
      // checking it out. Fetch-all moved to the files panel's f (also lazygit).
      { id: "branches.fastForward", keys: [ch("f")], label: "fast-forward" },
      // lazygit's s: the sort-order menu (recency / alphabetical / date),
      // persisted like every other pref. Same id family as remotes.sortOrder,
      // but a distinct handler — the two panels sort different ref spaces.
      { id: "branches.sortOrder", keys: [ch("s")], label: "sort order", footer: false },
      // lazygit's -: back to the branch checked out before this one (@{-1}).
      { id: "branches.previous", keys: [ch("-")], label: "prev branch", footer: false },
      // Forge browser/PR verbs (lazygit's o/O/<c-y>): create-PR page, the PR
      // options menu, copy the PR/compare URL. URL-derived from origin's remote.
      { id: "branches.openPr", keys: [ch("o")], label: "create PR", footer: false },
      // help:true (footer stays short) — the PR-options menu appears nowhere
      // else in-app, so the help modal is a user's only way to find shift+o.
      { id: "branches.prOptions", keys: [sh("o")], label: "PR options", footer: false },
      { id: "branches.copyPrUrl", keys: [ctrl("y")], label: "copy PR url", footer: false },
      // lazygit's G: open the EXISTING PR (feature 2, GitHub PR status).
      { id: "branches.openPrInBrowser", keys: [sh("g")], label: "open PR", footer: false },
      DIFFING_MENU_ROW,
      DIFFTOOL_ROW,
      WORKTREE_FROM_REF_ROW,
      ...TAB_ROWS,
    ],

    // Shares the branches slot as a tab (lazygit's branches window). Rows are
    // two-level (remote rows + their branch rows); handlers branch on the
    // selected row's kind, the files panel's dir/file precedent.
    remotes: [
      // Remote row: expand/collapse. Branch row: check out (menu — new local
      // tracking branch or detached; a same-named local checks out directly).
      { id: "remotes.checkout", keys: [sp("space")], label: "checkout" },
      // Enter mirrors space on remote rows (the files-panel dir gesture) and
      // opens the branch log on branch rows. Enter alone, like list.open: l/→
      // moved to panel movement.
      { id: "remotes.open", keys: [sp("enter")], label: "expand/open" },
      // Remote row (or empty panel): add a remote. Branch row: new local
      // branch off it — lazygit's n in each of its two contexts.
      { id: "remotes.new", keys: [ch("n")], label: "new" },
      // Remote row: remove the remote. Branch row: delete ON the remote.
      { id: "remotes.delete", keys: [ch("d")], label: "delete" },
      { id: "remotes.edit", keys: [ch("e")], label: "edit remote" },
      { id: "remotes.fetch", keys: [ch("f")], label: "fetch" },
      // lazygit's remotes s: no recency here — the reflog records local
      // checkouts only, so there is nothing to order remote branches by.
      { id: "remotes.sortOrder", keys: [ch("s")], label: "sort order", footer: false },
      DIFFING_MENU_ROW,
      DIFFTOOL_ROW,
      WORKTREE_FROM_REF_ROW,
      ...TAB_ROWS,
    ],

    // Shares the branches slot as a tab (lazygit's branches window), so it
    // repeats the tab rows and its own jump digit is the slot's.
    tags: [
      { id: "tags.checkout", keys: [sp("space")], label: "checkout" },
      { id: "tags.new", keys: [ch("n")], label: "new" },
      { id: "tags.delete", keys: [ch("d")], label: "delete" },
      { id: "tags.push", keys: [sh("p")], label: "push" },
      { id: "tags.reset", keys: [ch("g")], label: "reset to" },
      DIFFING_MENU_ROW,
      DIFFTOOL_ROW,
      WORKTREE_FROM_REF_ROW,
      ...TAB_ROWS,
    ],

    commits: [
      // lazygit's space: check the commit out, detaching HEAD.
      { id: "commits.checkout", keys: [sp("space")], label: "checkout", footer: false },
      // The cherry-pick copy buffer (lazygit's C/V): C toggles the range (or the
      // cursor commit) into the buffer, V pastes the set onto HEAD. ctrl+r
      // (RESET_PICK_ROW below) clears it. V is only meaningful with a non-empty
      // buffer, so it stays out of the footer (the title count + help carry it).
      { id: "commits.copyPick", keys: [sh("c")], label: "copy pick" },
      { id: "commits.pastePick", keys: [sh("v")], label: "paste picks", footer: false },
      // lazygit's B: mark this commit as the EXCLUSIVE base of a branch rebase
      // (the only route to `rebase --onto`). Toggles; the branches r menu reads
      // the mark. Out of the footer — meaningful only paired with the r menu.
      { id: "commits.markBase", keys: [sh("b")], label: "mark rebase base", footer: false },
      // lazygit's *: range-select every commit on top of the base branch.
      {
        id: "commits.selectBranch",
        keys: [ch("*")],
        label: "select branch commits",
        footer: false,
      },
      // Shadows global.amend (A) while this panel is focused — deliberate,
      // lazygit's binding: amend the STAGED changes into the selected commit.
      { id: "commits.amendInto", keys: [sh("a")], label: "amend into" },
      // lazygit's amendAttribute menu: reset/set author, add co-author.
      { id: "commits.amendAttribute", keys: [ch("a")], label: "author", footer: false },
      { id: "commits.reword", keys: [ch("r")], label: "reword" },
      // lazygit's binding: tag any commit, not just HEAD.
      { id: "commits.tag", keys: [sh("t")], label: "tag commit" },
      // Opens the rebase-plan editor spanning this commit..HEAD (lazygit's i).
      { id: "commits.rebasePlan", keys: [ch("i")], label: "rebase plan" },
      // lazygit's n on a commit: branch off it (the reflog panel already had
      // this; the commits panel never did).
      { id: "commits.newBranch", keys: [ch("n")], label: "new branch", footer: false },
      // lazygit's e: rebase so it STOPS at this commit. Opens the plan with
      // the row pre-tagged `edit` rather than starting blind — the editor is
      // the preview lazygit does without, and enter executes.
      { id: "commits.editCommit", keys: [ch("e")], label: "edit (stop here)", footer: false },
      // lazygit's <c-k>/<a-up> and <c-j>/<a-down>: move the commit one step in
      // history via a one-shot planned rebase. ctrl+j only arrives on
      // kitty-protocol terminals (legacy encodes it as linefeed); alt+↓ is the
      // fallback, same pairing lazygit ships.
      {
        id: "commits.moveUp",
        keys: [ctrl("k"), alt("up")],
        label: "move commit up",
        display: "ctrl+k / alt+↑",
        footer: false,
      },
      {
        id: "commits.moveDown",
        keys: [ctrl("j"), alt("down")],
        label: "move commit down",
        display: "ctrl+j / alt+↓",
        footer: false,
        help: true,
      },
      // lazygit's <c-s>: scope the log to a pathspec (typeahead prompt). No
      // collision — ctrl+s is bound nowhere else.
      { id: "commits.filterPath", keys: [ctrl("s")], label: "filter by path", footer: false },
      { id: "commits.squash", keys: [ch("s")], label: "squash" },
      { id: "commits.fixup", keys: [ch("f")], label: "fixup" },
      // The other half of the fixup workflow (lazygit's F/S): F commits the
      // staged changes as a fixup! targeting the selection; S autosquashes
      // every fixup above (and onto) it in one rebase.
      { id: "commits.createFixup", keys: [sh("f")], label: "create fixup", footer: false },
      { id: "commits.squashFixups", keys: [sh("s")], label: "squash fixups", footer: false },
      { id: "commits.drop", keys: [ch("d")], label: "drop" },
      // lazygit's key. `v` (its old home) is the range-select toggle now.
      { id: "commits.revert", keys: [ch("t")], label: "revert" },
      // lazygit's binding, in both panels that reset. Shadows list.first only in
      // the sense that it once did: top/bottom is </> now, so `g` is free.
      { id: "commits.reset", keys: [ch("g")], label: "reset" },
      // lazygit's y: the copy-ATTRIBUTE menu (sha / subject / message /
      // author / diff / URL), which stage already had on lazygit's own key. A
      // range collapses it to the instant multi-sha copy. <c-o> in this panel is
      // the DIRECT copy (list.yank over the registry's sha), as lazygit splits it.
      { id: "commits.yank", keys: [ch("y")], label: "yank", footer: false },
      // lazygit's commits o: open the commit's web page (forge from origin).
      { id: "commits.openInBrowser", keys: [ch("o")], label: "open in browser", footer: false },
      // The revision lens: the explorer pinned to this commit's tree (see
      // branches.tree for why `U`).
      { id: "commits.tree", keys: [sh("u")], label: "browse tree" },
      // lazygit's GoInto on a commit: its changed files, which is also where a
      // custom patch begins (toggle a file in). NOT ctrl+p — that means "options
      // for the active patch" in every other context, and claiming it here made
      // the options menu unreachable from the one panel that starts patches:
      // "already building a patch from a1b2c3d — ctrl+p → reset first" fired,
      // and ctrl+p re-ran this handler and reprinted it, with no way out but
      // leaving the panel. Shadows list.open's enter; 0 still focuses the diff.
      { id: "commits.viewFiles", keys: [sp("enter")], label: "view files" },
      // Also bound in the files context (same id): find the staged changes'
      // base commit and jump to it.
      { id: "commits.findFixupBase", keys: [ctrl("f")], label: "find fixup base", footer: false },
      RESET_PICK_ROW,
      DIFFING_MENU_ROW,
      DIFFTOOL_ROW,
      WORKTREE_FROM_REF_ROW,
      // The commits slot gained a Reflog tab (PANEL_TABS): ]/[ cycle to it.
      ...TAB_ROWS,
    ],

    // Shares the commits slot as a tab (lazygit's commits window: Commits ·
    // Reflog). HEAD's reflog as a browsable log — full commit-diff main pane
    // per entry, lazygit's reflog action set.
    reflog: [
      // lazygit's reflog space: check the entry out, detaching HEAD.
      { id: "reflog.checkout", keys: [sp("space")], label: "checkout", footer: false },
      // lazygit's reflog g: reset onto the entry (soft/mixed/hard menu).
      { id: "reflog.reset", keys: [ch("g")], label: "reset" },
      // lazygit's reflog c copies-for-cherry-pick (its paste model); ours is
      // the direct confirm-gated pick, the log.pick idiom. DELIBERATE SHADOW:
      // c shadows global.commit while reflog is focused — lazygit's reflog c
      // shadows its commit key the same way, and commit stays reachable from
      // every other panel (the commits.createFixup F precedent).
      { id: "reflog.cherryPick", keys: [ch("c")], label: "cherry-pick" },
      // Toggle the cursor entry into the cherry-pick copy buffer (lazygit's C).
      // Distinct from the direct `c` pick above: C copies, c picks immediately.
      { id: "reflog.copyPick", keys: [sh("c")], label: "copy pick" },
      RESET_PICK_ROW,
      { id: "reflog.newBranch", keys: [ch("n")], label: "new branch" },
      // The revision lens (see branches.tree for why `U`).
      { id: "reflog.tree", keys: [sh("u")], label: "browse tree" },
      DIFFING_MENU_ROW,
      DIFFTOOL_ROW,
      WORKTREE_FROM_REF_ROW,
      ...TAB_ROWS,
    ],

    stash: [
      // lazygit's keys. <space> also restores stage's own "space = the panel's
      // primary action" pattern, which this panel was the only one to break;
      // `g` is lazygit's wart (reset everywhere else) taken for parity.
      { id: "stash.apply", keys: [sp("space")], label: "apply" },
      { id: "stash.pop", keys: [ch("g")], label: "pop" },
      { id: "stash.drop", keys: [ch("d")], label: "drop" },
      // lazygit's r. git has no rename, so the entry is re-stored and lands at
      // stash@{0} — renameStash's header has the why; the cursor follows it.
      { id: "stash.rename", keys: [ch("r")], label: "rename" },
      DIFFING_MENU_ROW,
      WORKTREE_FROM_REF_ROW,
    ],

    explorer: [
      // Enter opens: expand/collapse on a dir row, focus the main pane on a
      // file row (the shell branches on the selected row's kind).
      { id: "explorer.open", keys: [sp("enter")], label: "open" },
      // The tree keys every vim file explorer ships (nvim-tree, neo-tree, lf),
      // one level at a time and asymmetric where enter is a toggle: l unfolds
      // or descends, h folds, or from a file walks OUT to the parent and folds
      // that — the gesture the panel had no key for at all.
      // They take h/l/←/→ off list.prevPanel/nextPanel, which are INERT here:
      // the explorer is a WINDOW, not a PANEL_ORDER slot, so cyclePanel returns
      // without moving. Blessed as intended shadows in keys.test.
      // "fold", not "collapse/expand": the pair sits AHEAD of explorer.jumpBack,
      // and the footer drops its tail wholesale on overflow (Footer.tsx), so
      // the longer label cost the "1-5 git panels" signpost every terminal
      // under 89 columns — the row that exists precisely to name the way back
      // while the git panels are off screen. This label keeps both at 80.
      { id: "explorer.collapse", keys: [ch("h"), sp("left")], label: "fold", display: "h/l" },
      {
        id: "explorer.expand",
        keys: [ch("l"), sp("right")],
        label: "expand",
        footer: false,
        help: false,
      },
      // lazygit's e, reaching what its files panel cannot: that panel lists
      // CHANGED files, so a clean file had no route into $EDITOR from anywhere
      // in stage. Its own id, not files.edit — same key and meaning, but the
      // selection comes from a different panel, so it needs its own handler.
      { id: "explorer.edit", keys: [ch("e")], label: "edit", footer: false },
      ...TAB_ROWS,
      // Footer label rewritten live per state; the static label (help modal)
      // describes the whole cycle.
      // <c-v> to match files.viewFile — the same action must not move key
      // between the two file panels, even though v is free here (the explorer
      // has no lazygit counterpart and rangeSelect: false).
      { id: "explorer.viewFile", keys: [ctrl("v")], label: "cycle view" },
      ...TREE_FOLD_ROWS,
      // Dispatch-wise global.jump already covers these keys; this row exists
      // so the footer TELLS you the way back while the git panels (and their
      // jump badges) are off screen. Same handler behavior.
      {
        id: "explorer.jumpBack",
        keys: JUMP_DIGITS,
        label: "git panels",
        display: "1-5",
      },
    ],

    search: [
      ...TAB_ROWS,
      // The panel's `/` input IS the grep query (the filter idiom); enter on
      // a hit focuses the main pane at the match's line via generic
      // list.open. This row exists so the footer tells the way back while
      // the git panels are off screen (dispatch-wise global.jump covers it).
      {
        id: "search.jumpBack",
        keys: JUMP_DIGITS,
        label: "git panels",
        display: "1-5",
      },
    ],

    list: [
      // The range rows come FIRST on purpose. A plain-arrow spec tolerates a
      // stray shift bit (the kitty shift+enter idiom — see matchKeySpec), so
      // with list.down ahead of them it answered shift+↓ and they could never
      // fire: extending a range by shifted arrow, lazygit's own gesture, was
      // dead here and only J/K worked. Ordering fixes that; narrowing the
      // matcher instead cost every OTHER context its shift-tolerance (shift+↓
      // stopped scrolling the diff and the staging editor). Pinned by a
      // dispatch-level test, not a matcher one — two rows legitimately match
      // shift+↓, so ORDER is the invariant.
      // Starts a range when none is active, then behaves like the v anchor.
      // DELIBERATE collapse of lazygit's two modes: its shift+arrow range is
      // "non-sticky" (a plain movement CANCELS it); ours stays sticky either
      // way — one model, and esc is the one cancel gesture.
      {
        id: "list.rangeDown",
        keys: [sp("down", true)],
        label: "extend selection",
        display: "shift+↓/↑",
        footer: false,
      },
      {
        id: "list.rangeUp",
        keys: [sp("up", true)],
        label: "extend up",
        footer: false,
        help: false,
      },
      { id: "list.down", keys: DOWN, label: "navigate", display: "j/k" },
      { id: "list.up", keys: UP, label: "up", footer: false, help: false },
      // lazygit's prevPage/nextPage: move the cursor by the panel's VISIBLE rows.
      // `,` is theirs — stage's settings modal moved to `;` for it, which also
      // clears the rule's one violation (a global on a key lazygit spends).
      { id: "list.pageUp", keys: [ch(",")], label: "page", display: ",/.", footer: false },
      { id: "list.pageDown", keys: [ch(".")], label: "page down", footer: false, help: false },
      { id: "list.first", keys: FIRST, label: "first/last", display: "</>", footer: false },
      { id: "list.last", keys: LAST, label: "last", footer: false, help: false },
      // enter + lazygit's focusMainView 0; l/→ are panel movement now (below).
      // 0 is REQUIRED by that move, not decoration: the panels whose own row
      // claims enter (status, files, explorer, remotes) would otherwise have
      // no key left that reaches the main pane, and it takes over l/→'s old
      // job of keeping "focus diff" in the footer where enter is shadowed.
      { id: "list.open", keys: [sp("enter"), ch("0")], label: "focus diff" },
      // lazygit's prevBlock/nextBlock, in the LIST context only — the main
      // pane keeps h/← as back (lazygit binds nothing there, so it is ours to
      // spend). Both readings are the same gesture: h goes left, to the
      // previous panel or out of main to the sidebar on its left.
      { id: "list.prevPanel", keys: [ch("h"), sp("left")], label: "prev panel", footer: false },
      { id: "list.nextPanel", keys: [ch("l"), sp("right")], label: "next panel", footer: false },
      // lazygit's range select: v anchors (sticky — j/k then extends), esc
      // clears. shift+j/k selects ranges in the panels whose registry entry
      // sets rangeSelect (explorer does not, so App degrades J/K to plain
      // movement there — a highlighted span no verb consumes would lie).
      { id: "list.rangeToggle", keys: [ch("v")], label: "select", footer: false },
      // lazygit's scrollDownMain-alt1/scrollUpMain-alt1: read the diff WITHOUT
      // leaving the panel — the round trip through enter/0 and esc is the thing
      // its navigation leans on hardest, and stage had no way to do it at all.
      // They cost the range rows their J/K, which is no loss: shift+arrows are
      // lazygit's OWN range keys, already bound beside them — though this
      // change is what proved they never FIRED (see matchKeySpec's exact set).
      // Reachable only from the list chain, so the main pane keeps K for LSP
      // hover and the isolated editors keep J/K for hunk nav.
      {
        id: "list.scrollMainDown",
        keys: [sh("j")],
        label: "scroll diff",
        display: "J/K",
        footer: false,
      },
      {
        id: "list.scrollMainUp",
        keys: [sh("k")],
        label: "scroll diff up",
        footer: false,
        help: false,
      },
      // lazygit's copyToClipboard, on lazygit's key: the DIRECT copy of the
      // row's own value. Its other copy route, the attribute menu, is `y` —
      // which stage already has in the commits panel (commits.yank). `y` in the
      // OTHER panels is deliberately unbound and reserved for the same menu
      // shape (lazygit's files copyFileInfoToClipboard); binding it to this
      // direct copy as well would be the alias the keymap rule forbids.
      // One universal copy key: each panel's
      // registry says what its row yanks. Panels with bespoke yanks (commits'
      // sha/range) shadow this by dispatch order; panels with no yankText
      // no-op.
      { id: "list.yank", keys: [ctrl("o")], label: "yank", footer: false },
      { id: "list.filter", keys: [ch("/")], label: "filter", footer: false },
      // Only meaningful while a committed filter is active (handler no-ops
      // otherwise), so it stays out of the footer to keep hints truthful.
      { id: "list.clearFilter", keys: [sp("escape")], label: "clear filter", footer: false },
    ],

    global: [
      { id: "global.commit", keys: [ch("c")], label: "commit" },
      { id: "global.amend", keys: [sh("a")], label: "amend", footer: false },
      {
        id: "global.jump",
        keys: JUMP_DIGITS,
        label: "jump to panel",
        display: "1-5",
        footer: false,
      },
      // The explorer WINDOW (the sidebar swaps wholesale), toggling back to the
      // git panel it was opened from. E is free in every context stage binds,
      // and lazygit spends it only on editSelectHunk inside its staging main
      // view — which stage isolates as its own chain, so no reflex collides.
      // Not a digit any more: 1-5 address the git stack, and a digit that
      // REPLACED that stack read as a peer of panels it is not.
      { id: "global.explorer", keys: [sh("e")], label: "explorer", footer: false },
      { id: "global.nextPanel", keys: [sp("tab")], label: "next panel", footer: false },
      { id: "global.prevPanel", keys: [sp("tab", true)], label: "prev panel", footer: false },
      // Uppercase, matching lazygit: r stays free for panel verbs (branches
      // rebase, commits reword). Rename/reword shadow R in their own panels —
      // the watcher auto-refreshes, so manual refresh is nearly vestigial.
      { id: "global.refresh", keys: [sh("r")], label: "refresh", footer: false },
      // lazygit's extrasMenu: show/hide/focus the command-log strip.
      { id: "global.commandLog", keys: [ch("@")], label: "command log", footer: false },
      // Live content grep (fff-backed; no fallback — honest absence). <c-g>,
      // not F: F is a panel verb in lazygit (force checkout, create fixup) and
      // was shadowed by both of ours, leaving grep unreachable from branches
      // and commits. <c-g> is bound in neither tool.
      { id: "global.grep", keys: [ctrl("g")], label: "grep", footer: false },
      // The review-comment list. Punctuation matches on key.sequence, and #
      // is otherwise unused in every context.
      { id: "global.review", keys: [ch("#")], label: "review comments", footer: false },
      // The custom-patch options menu, reachable while a patch is ACTIVE
      // (the commits-panel row above starts one; this one operates on it).
      { id: "global.patchOptions", keys: [ctrl("p")], label: "patch options", footer: false },
      // lazygit's :. Resolve/preview/run through the custom-command machinery.
      { id: "global.shellCommand", keys: [ch(":")], label: "shell command", footer: false },
      // The panels' copy of the paused-op menu (see the `conflict` context).
      // lazygit binds it globally too, with a disabled reason when nothing is
      // in progress, so `m` explains itself rather than going dead.
      { id: "op.menu", keys: [ch("m")], label: "merge/rebase options", footer: false },
      // lazygit's z: invert the newest reflog action (typed confirm first).
      { id: "global.undo", keys: [ch("z")], label: "undo", footer: false },
      // Z is lazygit's own redo default too (user_config.go) — full parity.
      { id: "global.redo", keys: [sh("z")], label: "redo", footer: false },
      ...screenModeRows(),
      // lazygit's <c-z>: hand the terminal back to the shell (fg resumes).
      { id: "global.suspend", keys: [ctrl("z")], label: "suspend", footer: false },
      // lazygit's <c-w>: session-only, view diffs only (staging stays exact).
      { id: "global.whitespace", keys: [ctrl("w")], label: "toggle whitespace", footer: false },
      // lazygit's }/{: session-only diff context nudges (the settings row persists).
      { id: "global.moreContext", keys: [ch("}")], label: "more diff context", footer: false },
      {
        id: "global.lessContext",
        keys: [ch("{")],
        label: "less diff context",
        footer: false,
        help: false,
      },
      // lazygit's )/(: session-only rename-similarity nudges (the settings row persists).
      { id: "global.moreRenames", keys: [ch(")")], label: "rename similarity", footer: false },
      {
        id: "global.lessRenames",
        keys: [ch("(")],
        label: "rename similarity down",
        footer: false,
        help: false,
      },
      // lazygit's openRecentRepos. commits.resetPick claims ctrl+r first in
      // commits/log/reflog, and that IS lazygit's behavior, not a collision to
      // "fix": its openRecentRepos is registered with ViewName: "" (global)
      // while resetCherryPick sits on the commits controller, and its <c-R>
      // lowercases to the very same key through GetKey.
      { id: "global.recentRepos", keys: [ctrl("r")], label: "recent repos", footer: false },
      // `;`, not the `,` every editor uses for preferences: lazygit spends `,`
      // on prevPage, and a globally reachable binding may not sit on a key it
      // binds (see CLAUDE.md). Home row, unshifted, free in both tools.
      { id: "global.settings", keys: [ch(";")], label: "settings", footer: false },
      { id: "global.help", keys: [ch("?")], label: "help" },
      { id: "global.quit", keys: [ch("q"), ctrl("c")], label: "quit", display: "q" },
    ],
  };
}

/**
 * The live table every consumer reads (dispatch, footer, help). Config
 * overrides mutate it in place via setKeyOverrides, before the app renders.
 */
export const KEY_BINDINGS: Record<KeyContext, KeyBinding[]> = buildKeyBindings();

// ── config overrides ──────────────────────────────────────────────────────────

const NOTATION_SPECIALS: Record<string, SpecialKeyName> = {
  enter: "enter",
  esc: "escape",
  escape: "escape",
  space: "space",
  tab: "tab",
  backspace: "backspace",
  delete: "delete",
  up: "up",
  down: "down",
  left: "left",
  right: "right",
  pgup: "pageup",
  pgdown: "pagedown",
  pgdn: "pagedown", // what the footer/help display for pagedown
  home: "home",
  end: "end",
};

// Chars that need angle notation: "," is the alias separator.
const NOTATION_CHARS: Record<string, string> = { comma: "," };

// Legacy terminals deliver these ctrl combos as other keys (ctrl+i = tab,
// ctrl+m = return, ctrl+h = backspace, ctrl+j = linefeed), so a binding on
// them would validate but never fire — reject rather than accept a dead key.
// This guards USER overrides; a curated default (commits.moveDown) may still
// carry ctrl+j because it ships the alt+↓ fallback in the same row.
const CTRL_ALIASED = new Set(["i", "m", "h", "j"]);

function parseKeyAtom(atom: string): KeySpec | null {
  const angled = /^<(.+)>$/.exec(atom)?.[1]?.toLowerCase();
  if (angled !== undefined) {
    const modified = /^([acs])-(.+)$/.exec(angled);
    if (modified) {
      const modifier = modified[1]!;
      const rest = modified[2]!;
      if (modifier === "c") {
        return LOWER_LETTER.test(rest) && !CTRL_ALIASED.has(rest)
          ? { char: rest, ctrl: true }
          : null;
      }
      if (modifier === "a") {
        // alt on specials only (<a-up>); <a-x> for a letter is rejected — the
        // same conservatism as the `alt` helper (option+letter is unicode).
        const special = NOTATION_SPECIALS[rest];
        return special ? { special, alt: true } : null;
      }
      const special = NOTATION_SPECIALS[rest];
      if (special) {
        return { special, shift: true };
      }
      return LOWER_LETTER.test(rest) ? { char: rest, shift: true } : null;
    }
    const special = NOTATION_SPECIALS[angled];
    if (special) {
      return { special };
    }
    const char = NOTATION_CHARS[angled];
    return char ? { char } : null;
  }
  // Bare atoms are single printable ASCII chars; everything else (space,
  // control, unicode) must use <angle> notation.
  if (!/^[!-~]$/.test(atom)) {
    return null;
  }
  if (/^[A-Z]$/.test(atom)) {
    return { char: atom.toLowerCase(), shift: true };
  }
  return { char: atom };
}

/**
 * Parse lazygit-style key notation: "x", "X", "<c-s>", "<enter>", "<s-tab>",
 * comma-separated aliases ("j,<down>"), or "<disabled>" to unbind. Returns
 * null when the notation is not understood.
 */
export function parseKeyNotation(value: string): KeySpec[] | "disabled" | null {
  const trimmed = value.trim();
  if (trimmed.toLowerCase() === "<disabled>") {
    return "disabled";
  }
  const atoms = trimmed.split(",").map((atom) => atom.trim());
  if (atoms.length === 0 || atoms.some((atom) => atom.length === 0)) {
    return null;
  }
  const specs: KeySpec[] = [];
  for (const atom of atoms) {
    const spec = parseKeyAtom(atom);
    if (!spec) {
      return null;
    }
    specs.push(spec);
  }
  return specs;
}

// Canonical notation token per special (NOTATION_SPECIALS holds parse-side
// aliases; this is the write side, so it picks one spelling per key).
const SPECIAL_NOTATION: Record<SpecialKeyName, string> = {
  enter: "enter",
  escape: "esc",
  space: "space",
  tab: "tab",
  backspace: "backspace",
  delete: "delete",
  up: "up",
  down: "down",
  left: "left",
  right: "right",
  pageup: "pgup",
  pagedown: "pgdn",
  home: "home",
  end: "end",
};

/**
 * One spec as the notation parseKeyNotation reads — the WRITE side for specs,
 * where keyEventToNotation is the write side for events.
 *
 * A comma becomes `<comma>` because a bare one is the alias separator, and a
 * ctrl-aliased letter (ctrl+j) round-trips here but parseKeyNotation still
 * refuses it: the table may carry such a key, a config may not. Callers that
 * WRITE notation must check, which is what lazygitKeys.test.ts pins.
 */
export function specToNotation(spec: KeySpec): string {
  if ("special" in spec) {
    const token = SPECIAL_NOTATION[spec.special];
    return spec.alt ? `<a-${token}>` : spec.shift ? `<s-${token}>` : `<${token}>`;
  }
  if (spec.ctrl) {
    return `<c-${spec.char}>`;
  }
  if (spec.char === ",") {
    return "<comma>";
  }
  return spec.shift ? spec.char.toUpperCase() : spec.char;
}

/** The special key this event reports, mirroring matchKeySpec's name checks. */
function eventSpecial(key: KeyEvent): SpecialKeyName | null {
  if (isEnterKey(key)) {
    return "enter";
  }
  if (isEscapeKey(key)) {
    return "escape";
  }
  if (key.name === "space" || key.sequence === " ") {
    return "space";
  }
  const name = key.name as SpecialKeyName;
  return name in SPECIAL_NOTATION ? name : null;
}

/**
 * Serialize one key event into the SAME lazygit notation parseKeyNotation
 * reads — the in-app recorder writes config.json entries with it. Returns
 * null for events the notation cannot express (meta/option chords, ctrl on
 * specials or aliased letters, multi-byte input); recording must refuse
 * those rather than write a token that will fail validation at startup.
 * Round-trip law (tested): parseKeyNotation(keyEventToNotation(e)) yields a
 * spec that matchKeySpec-matches e.
 */
export function keyEventToNotation(key: KeyEvent): string | null {
  if (key.meta || key.option) {
    return null;
  }
  const special = eventSpecial(key);
  if (special) {
    if (key.ctrl) {
      return null;
    }
    const token = SPECIAL_NOTATION[special];
    return key.shift ? `<s-${token}>` : `<${token}>`;
  }
  if (key.ctrl) {
    const name = key.name ?? "";
    return LOWER_LETTER.test(name) && !CTRL_ALIASED.has(name) ? `<c-${name}>` : null;
  }
  const sequence = key.sequence ?? "";
  if (/^[A-Z]$/.test(sequence)) {
    return sequence;
  }
  if (key.shift && LOWER_LETTER.test(key.name ?? "")) {
    return key.name!.toUpperCase();
  }
  if (sequence === ",") {
    return "<comma>"; // bare comma is the alias separator
  }
  if (/^[!-~]$/.test(sequence)) {
    // A shifted report with a lowercase sequence contradicts itself; the
    // plain-letter matcher would never fire for it.
    if (/^[a-z]$/.test(sequence) && key.shift) {
      return null;
    }
    return sequence;
  }
  return null;
}

// Both mutations of the live table are remembered, because each must survive
// the other: a later setKeyOverrides rebuilds from the defaults and would
// otherwise resurrect a binding the host cannot honour, and vice versa.
let keyOverrides: ReadonlyMap<string, KeySpec[]> = new Map();
let unavailableIds: ReadonlySet<string> = new Set();

/** Rebuild the live table from the defaults, then apply overrides and
 *  availability in that order — availability LAST, so a user's config can never
 *  bind a key the running environment cannot serve. */
function applyKeyTable(): void {
  const fresh = buildKeyBindings();
  for (const context of Object.keys(KEY_BINDINGS) as KeyContext[]) {
    KEY_BINDINGS[context] = fresh[context];
    for (const binding of KEY_BINDINGS[context]) {
      const specs = keyOverrides.get(binding.id);
      if (specs !== undefined) {
        binding.keys = specs;
        binding.display = undefined;
      }
      if (unavailableIds.has(binding.id)) {
        binding.keys = [];
        binding.display = undefined;
      }
    }
  }
}

/**
 * Binding ids the running environment cannot serve (no herdr host →
 * review.send). Empty keys is the same "unmatchable and hidden" state config's
 * `<disabled>` produces, so the footer, help and modal hint strips all drop the
 * row without a single conditional.
 *
 * Module state, deliberately NOT cleared by `setKeyOverrides({})` — the two are
 * independent, and a config reload must not un-hide a binding the host cannot
 * honour. Tests that set it must therefore reset it in their own afterEach.
 */
export function setBindingAvailability(ids: readonly string[]): void {
  unavailableIds = new Set(ids);
  applyKeyTable();
}

/**
 * What a candidate override map would leave unreachable, WITHOUT keeping it.
 *
 * The boot path needs the structure, not the sentence: a collision is fixable in
 * the app (rebind the victim, or drop the entry), while a typo'd id or an
 * unparseable key is not, so only the first deserves a modal instead of an exit.
 * Trial-applies and restores, so calling it has no effect on the live table.
 */
export function overrideConflicts(overrides: Record<string, unknown>): UnreachableBinding[] {
  const before = keyOverrides;
  const parsed = new Map<string, KeySpec[]>();
  for (const [id, value] of Object.entries(overrides)) {
    if (typeof value !== "string") {
      continue;
    }
    const specs = parseKeyNotation(value);
    if (specs !== null) {
      parsed.set(id, specs === "disabled" ? [] : specs);
    }
  }
  keyOverrides = parsed;
  applyKeyTable();
  const dead = bindingsDeadEverywhere();
  keyOverrides = before;
  applyKeyTable();
  return dead;
}

/**
 * A lazygit path used where a stage id belongs, named as such.
 *
 * stage's config file mirrors lazygit's SHAPE (sections, `keybinding`, `gui`),
 * which invites copying a lazygit `keybinding:` block straight in — where every
 * line is an unknown id, and since overrides are all-or-nothing the whole config
 * is refused. The ids stay stage's (one canonical name per row, no aliases), so
 * the fix is to say which name this is and where the translation lives.
 */
function lazygitNameError(path: string): string | null {
  const mapping = LAZYGIT_MAP[path];
  if (!mapping) {
    return null;
  }
  if (mapping.unmapped !== undefined) {
    return `"${path}" is lazygit's name, and stage has no counterpart (${mapping.unmapped})`;
  }
  const ids = mapping.ids ?? [];
  const more = ids.length > 1 ? ` (+${ids.length - 1} more)` : "";
  return (
    `"${path}" is lazygit's name — stage calls it "${ids[0]?.id}"${more};` +
    ` run \`stage --import\` to translate a lazygit config`
  );
}

/**
 * Apply `{"keys": {...}}` overrides from the config file to the live table.
 * All-or-nothing: any error leaves the defaults untouched and is returned for
 * the caller to surface (main.tsx exits with them, lazygit-style). An override
 * replaces every table row carrying that id (global.help exists twice), clears
 * curated display strings so the footer reflects the real keys, and `[]`
 * (from `<disabled>`) makes the binding unmatchable and hides it.
 *
 * Environment availability is re-applied on top of the result and survives this
 * call, including `setKeyOverrides({})` (see setBindingAvailability).
 */
export function setKeyOverrides(overrides: Record<string, unknown>): string[] {
  const errors: string[] = [];
  const knownIds = new Set(
    Object.values(KEY_BINDINGS)
      .flat()
      .map((binding) => binding.id),
  );
  const parsed = new Map<string, KeySpec[]>();
  for (const [id, value] of Object.entries(overrides)) {
    if (!knownIds.has(id)) {
      errors.push(lazygitNameError(id) ?? `unknown binding id "${id}"`);
      continue;
    }
    if (typeof value !== "string") {
      errors.push(`key for "${id}" must be a string`);
      continue;
    }
    const specs = parseKeyNotation(value);
    if (specs === null) {
      errors.push(`cannot parse key "${value}" for "${id}"`);
      continue;
    }
    parsed.set(id, specs === "disabled" ? [] : specs);
  }
  if (errors.length > 0) {
    return errors;
  }
  // Apply, then ask whether anything DIED. Validation up to here only proves the
  // notation parses; nothing has ever checked that a rebinding does not bury
  // another verb outright, and neither the footer nor the help modal would show
  // it — footerHints drops a fully-shadowed row on purpose. A user's `,` landing
  // on the settings key is the same failure as F-over-grep, with no test able to
  // see it (the table's own sweep runs on DEFAULTS).
  const before = keyOverrides;
  keyOverrides = parsed;
  applyKeyTable();
  const dead = bindingsDeadEverywhere();
  if (dead.length > 0) {
    // Roll back: all-or-nothing, exactly like a parse failure. `<disabled>` is
    // the supported way to remove a binding, so a collision that removes one is
    // never what the config meant.
    keyOverrides = before;
    applyKeyTable();
    return dead.map(
      (one) =>
        `"${one.id}" would be unreachable — "${one.buriedBy}" claims its key first` +
        ` (use "<disabled>" to remove a binding on purpose)`,
    );
  }
  return [];
}

const ALL_CONTEXTS = Object.keys(KEY_BINDINGS) as KeyContext[];

/** Find one live binding by id (menu-modal nav routes through list.* rows). */
function bindingById(id: string): KeyBinding | undefined {
  for (const context of ALL_CONTEXTS) {
    const found = KEY_BINDINGS[context].find((binding) => binding.id === id);
    if (found) {
      return found;
    }
  }
  return undefined;
}

/** True when the live binding with this id matches the event. */
export function matchesBindingId(id: string, key: KeyEvent): boolean {
  const binding = bindingById(id);
  return binding !== undefined && matchesKey(binding, key);
}

/**
 * Some ids repeat across contexts with NARROWED keys (global.quit exists in
 * `filter` as ctrl+c only, so typing q stays text). Display and listing must
 * use the FULLEST definition — first-match would call quit "ctrl+c" and file
 * it among the filter rows. Primacy is decided ONCE from the pristine
 * defaults: an override rewrites every copy to the same keys, so judging
 * richness on the LIVE table would teleport a just-recorded binding to its
 * first-context position. Dispatch (bindingById) is untouched.
 */
const DEFAULT_BINDINGS = buildKeyBindings();

const PRIMARY_CONTEXT: ReadonlyMap<string, KeyContext> = (() => {
  const best = new Map<string, { context: KeyContext; keys: number }>();
  for (const context of Object.keys(DEFAULT_BINDINGS) as KeyContext[]) {
    for (const binding of DEFAULT_BINDINGS[context]) {
      const current = best.get(binding.id);
      // On a TIE the id's own namespace wins (global.quit → `global`, not the
      // equally-rich `plan` copy that now also carries q). Without it the tie
      // goes to whichever context is built first, which files a global verb
      // under a mode that merely repeats it.
      const better =
        current !== undefined &&
        (binding.keys.length > current.keys ||
          (binding.keys.length === current.keys && context === binding.id.split(".")[0]));
      if (!current || better) {
        best.set(binding.id, { context, keys: binding.keys.length });
      }
    }
  }
  return new Map([...best].map(([id, value]) => [id, value.context]));
})();

/** A binding's DEFAULT specs (union across contexts) — the recorder treats
 *  re-recording one of these as "restore the default", not a custom override
 *  (which would also silently drop the other default aliases). */
export function defaultSpecsForBinding(id: string): KeySpec[] {
  const specs: KeySpec[] = [];
  for (const context of Object.keys(DEFAULT_BINDINGS) as KeyContext[]) {
    for (const binding of DEFAULT_BINDINGS[context]) {
      if (binding.id === id) {
        specs.push(...binding.keys);
      }
    }
  }
  return specs;
}

function primaryBindingById(id: string): KeyBinding | undefined {
  const context = PRIMARY_CONTEXT.get(id);
  const primary = context ? KEY_BINDINGS[context].find((binding) => binding.id === id) : undefined;
  return primary ?? bindingById(id);
}

/**
 * Display string for one live binding id ("" when unknown or disabled) — for
 * hint text outside the footer/help derivations (e.g. the crash fallback), so
 * config overrides can never make a hint lie.
 */
export function bindingDisplayById(id: string): string {
  const binding = primaryBindingById(id);
  return binding ? bindingDisplay(binding) : "";
}

/** The human label for one binding id ("" when unknown) — the settings keys tab
 *  shows it beside the id, which alone does not say what `plan.moveDown` does. */
export function bindingLabelById(id: string): string {
  return primaryBindingById(id)?.label ?? "";
}

/** Every binding id, deduped, each at its PRIMARY (default-table) position —
 *  stable across overrides, so recording never re-sorts the keys tab.
 *  Environment-unavailable ids are omitted: the settings keys tab would
 *  otherwise show an empty, rebindable row for a verb this machine cannot run,
 *  and the recorder would "bind" it only for the availability pass to re-empty
 *  it on the next rebuild. */
export function allBindingIds(): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const context of ALL_CONTEXTS) {
    for (const binding of KEY_BINDINGS[context]) {
      if (unavailableIds.has(binding.id)) {
        continue;
      }
      if (!seen.has(binding.id) && PRIMARY_CONTEXT.get(binding.id) === context) {
        seen.add(binding.id);
        ids.push(binding.id);
      }
    }
  }
  return ids;
}

/**
 * OTHER live bindings this event would also fire (the recorder's conflict
 * warning). Context overlap is not modeled — a same-key binding in a context
 * that never coexists is still reported, which errs toward telling the user.
 */
export function bindingsMatchingKey(key: KeyEvent, excludeId: string): string[] {
  const ids = new Set<string>();
  for (const context of ALL_CONTEXTS) {
    for (const binding of KEY_BINDINGS[context]) {
      if (binding.id !== excludeId && matchesKey(binding, key)) {
        ids.add(binding.id);
      }
    }
  }
  return [...ids];
}

// ── standalone matchers (modal-local keys, outside table dispatch) ────────────

// The two modifier-blind name checks every escape/enter consumer shares —
// matchKeySpec delegates here so terminal quirks live in exactly one place.
export function isEscapeKey(key: KeyEvent) {
  return key.name === "escape" || key.name === "esc" || key.sequence === "\u001b";
}

export function isEnterKey(key: KeyEvent) {
  return key.name === "return" || key.name === "enter";
}

// Confirm/help/quit gates are deliberately fixed specs: y/n/esc answer modals
// and ctrl+c must always work, regardless of user overrides.
const YES_SPEC = ch("y");
const NO_SPEC = ch("n");
const HELP_SPEC = ch("?");
const QUIT_SPECS = [ch("q"), ctrl("c")];
// The stalled-write abort: `x` matches the abort verb the conflict/rebase
// banners already teach, and it is fixed for the same reason — the modal it
// answers can appear while any other context is live.
const STALL_ABORT_SPEC = ch("x");
// The stalled modal's third answer, fixed for the same reason as its abort.
const STALL_UNLOCK_SPEC = ch("u");

export const isConfirmYesKey = (key: KeyEvent) => matchKeySpec(YES_SPEC, key) || isEnterKey(key);
export const isConfirmNoKey = (key: KeyEvent) => isEscapeKey(key) || matchKeySpec(NO_SPEC, key);
export const isHelpKey = (key: KeyEvent) => matchKeySpec(HELP_SPEC, key);
export const isQuitKey = (key: KeyEvent) => QUIT_SPECS.some((spec) => matchKeySpec(spec, key));
export const isStallAbortKey = (key: KeyEvent) => matchKeySpec(STALL_ABORT_SPEC, key);
export const isStallUnlockKey = (key: KeyEvent) => matchKeySpec(STALL_UNLOCK_SPEC, key);
/** The commit editor's unlock. A CHORD because every printable key there
 *  belongs to the message; ctrl+g in particular is unbound in opentui's
 *  textarea (its binding table), so it shadows no editing key. */
export const isUnlockSignerKey = (key: KeyEvent) =>
  key.ctrl && (key.name === "g" || key.sequence === "\u0007");

/**
 * Map a matched global.jump key to its panel: the spec's position in the live
 * binding is the panel's position, so config overrides stay in lockstep with
 * dispatch (an override with N keys jumps to the first N panels).
 */
export function panelJumpTarget(key: KeyEvent, bindingId = "global.jump"): PanelId | null {
  // Resolved against the binding that MATCHED (explorer.jumpBack has its own
  // keys): resolving through global.jump would break the moment a config
  // override remaps it — the explorer's keys would still match but map to
  // nothing, leaving dead keys under a footer that still advertises them.
  const jump = bindingById(bindingId);
  if (!jump) {
    return null;
  }
  const index = jump.keys.findIndex((spec) => matchKeySpec(spec, key));
  return index >= 0 ? (PANEL_ORDER[index] ?? null) : null;
}

/**
 * Display string for the Nth panel's jump key, from the LIVE global.jump
 * binding so config overrides keep the panel-title badges truthful; null when
 * the binding has no key for that position (badge is omitted).
 */
export function panelJumpDisplay(index: number): string | null {
  const spec = bindingById("global.jump")?.keys[index];
  return spec ? displayKeySpec(spec) : null;
}

// ── derived UI (dispatch order, footer, help) ─────────────────────────────────

/**
 * The dispatch order for a given UI state: most-specific context first, then
 * shared list nav (for side panels), then globals. "conflict" outranks
 * everything while an operation is in progress, which is also why panel hints
 * for the same keys are suppressed in the footer during conflicts.
 */
export function contextChain(state: {
  staging: boolean;
  resolve?: boolean;
  plan?: boolean;
  focus: FocusArea;
  mainIsLog: boolean;
  mainIsReferences: boolean;
  inConflict: boolean;
  filterEditing?: boolean;
  mainSearchEditing?: boolean;
  cmdlogFocused?: boolean;
  patchPicker?: boolean;
  patchEdit?: boolean;
  mainSelect?: boolean;
  /** A review card's textarea is focused and composing. */
  composing?: boolean;
}): KeyContext[] {
  // The inline review composer owns every printable key, first of all: it is a
  // focused textarea sitting INSIDE the diff, so nothing else may claim a
  // keystroke while it is up.
  if (state.composing) {
    return ["noteEdit"];
  }
  // A focused filter input owns every printable key; only its own apply/clear
  // rows exist so no stray keystroke can reach panel actions.
  if (state.filterEditing) {
    return ["filter"];
  }
  // The main-search input isolates the same way (its own printable keys); the
  // committed-query and back peeling live in the `main` context, not here.
  if (state.mainSearchEditing) {
    return ["mainSearch"];
  }
  // The focused command log is isolated like staging, and for the same reason:
  // its scroll keys (j/k, d/u, </>) would otherwise fall through to panel
  // verbs. C/x stay reachable while an operation is paused.
  if (state.cmdlogFocused) {
    return state.inConflict ? ["conflict", "cmdlog"] : ["cmdlog"];
  }
  // Staging swallows everything except its own rows (which include help and
  // ctrl+c). One exception: during a paused conflict, C/x must stay reachable —
  // the staging editor is exactly where conflicts get resolved. C IS a staging
  // row now (commit-with-editor); conflict coming FIRST in the chain is what
  // keeps it meaning continue while an operation is paused.
  if (state.staging) {
    return state.inConflict ? ["conflict", "staging"] : ["staging"];
  }
  // Resolve mode is isolated the same way; it only exists during a conflict,
  // so C/x (continue/abort) stay reachable above it.
  if (state.resolve) {
    return state.inConflict ? ["conflict", "resolve"] : ["resolve"];
  }
  // The rebase-plan editor is isolated too, but never during a paused op
  // (it can only open when activity is normal), so its chain is just itself.
  if (state.plan) {
    return ["plan"];
  }
  // The patch builder's two layers, staging-style isolation. C/x stay
  // reachable: a patch VERB can pause on conflicts with the mode reopenable.
  if (state.patchEdit) {
    return state.inConflict ? ["conflict", "pbedit"] : ["pbedit"];
  }
  if (state.patchPicker) {
    return state.inConflict ? ["conflict", "pbfiles"] : ["pbfiles"];
  }
  // Select mode isolates like staging: its j/k/v/y would otherwise fall
  // through to the main context's scroll keys. C/x stay reachable while an
  // operation is paused (the mode is read-only and can stay open).
  if (state.mainSelect) {
    return state.inConflict ? ["conflict", "mainSelect"] : ["mainSelect"];
  }
  const chain: KeyContext[] = [];
  if (state.inConflict) {
    chain.push("conflict");
  }
  if (state.focus === "main") {
    chain.push(state.mainIsReferences ? "references" : state.mainIsLog ? "log" : "main");
  } else {
    // Every panel — status included, since it acquired a binding of its own —
    // is its own context above the shared list bindings.
    chain.push(state.focus);
    chain.push("list");
  }
  chain.push("global");
  return chain;
}

/**
 * Every dispatch chain the app can produce. Enumerated ONCE here so the
 * reachability sweep below and its test ask the same question — a test that
 * knew a state the app did not would be worse than no test.
 */
function everyChainState(): Array<{ label: string; chain: KeyContext[] }> {
  const base = {
    staging: false,
    focus: "files" as FocusArea,
    mainIsLog: false,
    mainIsReferences: false,
    inConflict: false,
  };
  const states: Array<{ label: string; state: Parameters<typeof contextChain>[0] }> = [
    ...ALL_PANELS.map((panel) => ({ label: panel, state: { ...base, focus: panel } })),
    { label: "main", state: { ...base, focus: "main" } },
    { label: "main:log", state: { ...base, focus: "main", mainIsLog: true } },
    { label: "main:refs", state: { ...base, focus: "main", mainIsReferences: true } },
    { label: "staging", state: { ...base, staging: true } },
    { label: "resolve", state: { ...base, resolve: true } },
    { label: "plan", state: { ...base, plan: true } },
    { label: "pbfiles", state: { ...base, patchPicker: true } },
    { label: "pbedit", state: { ...base, patchEdit: true } },
    { label: "cmdlog", state: { ...base, cmdlogFocused: true } },
    { label: "mainSelect", state: { ...base, mainSelect: true } },
    { label: "filter", state: { ...base, filterEditing: true } },
    { label: "mainSearch", state: { ...base, mainSearchEditing: true } },
    { label: "noteEdit", state: { ...base, composing: true } },
  ];
  // Each again with an operation paused, which prepends the `conflict` context.
  return [
    ...states,
    ...states.map((one) => ({ ...one, state: { ...one.state, inConflict: true } })),
  ].map(({ label, state }) => ({
    label: state.inConflict ? `${label}+conflict` : label,
    chain: contextChain(state),
  }));
}

/**
 * The EVENT a spec is meant to catch. Reachability must be judged by running the
 * real matcher over this, never by comparing specs: matchKeySpec tolerates stray
 * modifier bits on most specials, so `<enter>` also answers shift+enter and
 * would bury an `<s-enter>` row that no identity comparison can see. That is
 * exactly how shift+↓ stayed dead behind list.down.
 */
function eventForSpec(spec: KeySpec): KeyEvent {
  const shared = { ctrl: false, meta: false, shift: false, option: false, number: false };
  if ("special" in spec) {
    const name = spec.special;
    return {
      ...shared,
      name,
      sequence: name === "space" ? " " : name,
      raw: name,
      shift: spec.shift === true,
      option: spec.alt === true,
    } as KeyEvent;
  }
  const sequence = spec.shift ? spec.char.toUpperCase() : spec.char;
  return {
    ...shared,
    name: spec.char,
    sequence,
    raw: sequence,
    ctrl: spec.ctrl === true,
    shift: spec.shift === true,
  } as KeyEvent;
}

export interface UnreachableBinding {
  /** The binding no keypress can reach. */
  id: string;
  /** The binding that answers its key(s) first. */
  buriedBy: string;
  /** A chain where it is buried, for the message ("files", "main+conflict"). */
  where: string;
}

/**
 * Bindings no keypress can reach, in EVERY chain they appear in.
 *
 * Shadowing itself is the design — a panel row is meant to beat a global one,
 * and lazygit's per-view bindings shadow its globals identically. What has no
 * defence is a shadow nobody weighed: such a binding sits in the table with a
 * handler and can never fire, and NOTHING in the running app reveals it, because
 * footerHints drops a fully-shadowed row precisely so the footer cannot
 * advertise a key that does something else. Two shipped that way (files.viewFile
 * over list.rangeToggle on `v`, and grep buried under F in two panels).
 *
 * Partial shadowing stays legal and is load-bearing: list.open survives in the
 * files panel because files.editHunks takes only its enter, leaving 0.
 */
/**
 * Which bindings in `context` already answer this key — the SHADOW an imported
 * custom command will cast, since custom commands are matched before the table
 * (deliberately: a user's config key beats a built-in in that same panel).
 */
export function bindingsClaimingSpec(spec: KeySpec, context: KeyContext): string[] {
  const event = eventForSpec(spec);
  return (KEY_BINDINGS[context] ?? [])
    .filter((binding) => matchesKey(binding, event))
    .map((binding) => binding.id);
}

export function unreachableBindings(): UnreachableBinding[] {
  const dead: UnreachableBinding[] = [];
  for (const { label, chain } of everyChainState()) {
    const earlier: KeyBinding[] = [];
    for (const context of chain) {
      for (const binding of KEY_BINDINGS[context]) {
        // Empty keys is the `<disabled>` / unavailable-host state, not a shadow.
        if (binding.keys.length === 0) {
          continue;
        }
        let owner: KeyBinding | undefined;
        const free = binding.keys.filter((spec) => {
          const event = eventForSpec(spec);
          const claimed = earlier.find(
            (candidate) => candidate.id !== binding.id && matchesKey(candidate, event),
          );
          owner ??= claimed;
          return claimed === undefined;
        });
        if (free.length === 0 && owner) {
          dead.push({ id: binding.id, buriedBy: owner.id, where: label });
        }
        earlier.push(binding);
      }
    }
  }
  return dead;
}

/**
 * The subset that is dead in EVERY chain it appears in — a binding no keypress
 * anywhere can reach.
 *
 * Two criteria for two jobs, one sweep. Per-chain deaths are what the table's own
 * test blesses one by one: `global.commit` buried in the branches panel is
 * deliberate, and lazygit ships the same clash. But a CONFIG must not be judged
 * that way — rebinding commits.reword to `c` buries commit in the commits panel
 * and that is a legitimate choice, so flagging it would be noise. Losing a verb
 * outright is not a choice, and this is that list.
 */
export function bindingsDeadEverywhere(): UnreachableBinding[] {
  const perChain = unreachableBindings();
  const chains = everyChainState();
  const appearsIn = (id: string) =>
    chains.filter(({ chain }) =>
      chain.some((context) =>
        KEY_BINDINGS[context].some((binding) => binding.id === id && binding.keys.length > 0),
      ),
    ).length;
  const buriedIn = new Map<string, number>();
  for (const one of perChain) {
    buriedIn.set(one.id, (buriedIn.get(one.id) ?? 0) + 1);
  }
  const first = new Map(perChain.map((one) => [one.id, one]));
  return [...buriedIn.entries()]
    .filter(([id, count]) => count === appearsIn(id))
    .map(([id]) => first.get(id)!);
}

export interface KeyHint {
  /** The binding id, so the shell can rewrite a MODE toggle's label. */
  id: string;
  keys: string;
  label: string;
}

/** Footer hints derived from the active contexts (never hand-authored). */
export function footerHints(chain: KeyContext[]): KeyHint[] {
  const hints: KeyHint[] = [];
  const seenKeys = new Set<string>();
  for (const context of chain) {
    for (const binding of KEY_BINDINGS[context]) {
      if (binding.keys.length === 0) {
        continue; // disabled by config
      }
      // Dispatch precedence is per-key, not per-row: a more specific context may
      // claim only SOME of a multi-key binding (files.editHunks claims enter,
      // leaving list.open's l/→ free). Advertise the free keys only — dropping
      // the whole row when the primary is claimed hid working keys (l/→ "focus
      // diff" vanished on the files panel) and made code-nav unreachable by
      // keyboard-only users who never learned the secondary focus keys.
      const freeSpecs = binding.keys.filter((spec) => !seenKeys.has(displayKeySpec(spec)));
      for (const spec of binding.keys) {
        seenKeys.add(displayKeySpec(spec));
      }
      if (binding.footer === false || freeSpecs.length === 0) {
        continue;
      }
      // Curated `display` is only truthful when every key is free; a partial
      // shadow recomputes from the free specs so the footer never advertises a
      // claimed key (e.g. "enter" on list.open while files owns enter).
      const keys =
        freeSpecs.length === binding.keys.length
          ? bindingDisplay(binding)
          : freeSpecs.map(displayKeySpec).join("/");
      hints.push({ id: binding.id, keys, label: binding.label });
    }
  }
  return hints;
}

/**
 * Hints for a fixed list of ids, in the order given, skipping any the live
 * table cannot serve (config `<disabled>`, or an unavailable environment). For
 * the modals the context chain never reaches — the review list is dispatched by
 * the modal gate, so `footerHints` never sees its keys and the strip inside it
 * would otherwise have to be hand-written.
 */
export function bindingHints(ids: readonly string[]): KeyHint[] {
  const hints: KeyHint[] = [];
  for (const id of ids) {
    const binding = primaryBindingById(id);
    const keys = binding ? bindingDisplay(binding) : "";
    if (binding && keys !== "") {
      hints.push({ id, keys, label: binding.label });
    }
  }
  return hints;
}

/**
 * Help modal sections. A title may name a key, and MUST do so with `{key}` +
 * `keyId` rather than the literal — helpGroups substitutes the live display at
 * render, so a moved key (or a config override) can never leave a lie here.
 * Hand-written hint text is what let this modal advertise `F` for grep after
 * grep moved to ctrl+g. `{key}` may repeat (the tab-twice titles).
 */
export const HELP_SECTIONS: Array<{ title: string; context: KeyContext; keyId?: string }> = [
  { title: "Global", context: "global" },
  { title: "Panels (shared)", context: "list" },
  { title: "Filter input ({key} in a panel)", context: "filter", keyId: "list.filter" },
  // The title carries the shadow: helpGroups renders each section's own
  // context, so "Panels (shared)" lists enter as focus-diff regardless — only
  // this line tells the reader which of the two wins while status is focused.
  {
    title: "Status panel (its {key} replaces focus diff)",
    context: "status",
    keyId: "status.recentRepos",
  },
  { title: "Files panel", context: "files" },
  { title: "Worktrees panel ({key} from files)", context: "worktrees", keyId: "branches.nextTab" },
  {
    // "{key} twice", not "{key} {key}" — the display names BOTH tab keys ("]/["),
    // so repeating it read as "]/[ ]/[ from files".
    title: "Submodules panel ({key} twice from files)",
    context: "submodules",
    keyId: "branches.nextTab",
  },
  {
    title: "Explorer ({key} — the whole repo)",
    context: "explorer",
    keyId: "global.explorer",
  },
  { title: "Search ({key} — live grep)", context: "search", keyId: "global.grep" },
  { title: "Staging editor ({key} on a file)", context: "staging", keyId: "files.editHunks" },
  {
    title: "Resolve conflicts ({key} on a conflicted file)",
    context: "resolve",
    keyId: "files.editHunks",
  },
  { title: "Rebase plan ({key} on a commit)", context: "plan", keyId: "commits.rebasePlan" },
  { title: "Branches panel", context: "branches" },
  { title: "Remotes panel ({key} from branches)", context: "remotes", keyId: "branches.nextTab" },
  {
    title: "Tags panel ({key} twice from branches)",
    context: "tags",
    keyId: "branches.nextTab",
  },
  { title: "Commits panel (history editing)", context: "commits" },
  { title: "Reflog panel ({key} from commits)", context: "reflog", keyId: "branches.nextTab" },
  { title: "Branch log ({key} on a branch)", context: "log", keyId: "list.open" },
  { title: "References ({key} on an identifier)", context: "references", keyId: "main.references" },
  // Dispatched by the modal gate, not a context chain (the list is a modal).
  { title: "Review comments ({key})", context: "review", keyId: "global.review" },
  {
    title: "Writing a comment ({key} in select mode)",
    context: "noteEdit",
    keyId: "mainSelect.comment",
  },
  { title: "Stash panel", context: "stash" },
  { title: "During conflicts", context: "conflict" },
  { title: "Diff view", context: "main" },
  { title: "Search in view ({key} in the diff)", context: "mainSearch", keyId: "main.search" },
  { title: "Select lines ({key} in a diff)", context: "mainSelect", keyId: "main.select" },
  { title: "Command log ({key})", context: "cmdlog", keyId: "global.commandLog" },
  {
    title: "Custom patch: files ({key} on a commit)",
    context: "pbfiles",
    keyId: "commits.viewFiles",
  },
  { title: "Custom patch: lines ({key} on a file)", context: "pbedit", keyId: "pbfiles.open" },
];
