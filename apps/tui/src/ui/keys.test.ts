import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { KeyEvent } from "@opentui/core";
import {
  ALL_PANELS,
  HELP_SECTIONS,
  KEY_BINDINGS,
  allBindingIds,
  bindingDisplay,
  bindingDisplayById,
  bindingHints,
  contextChain,
  footerHints,
  keyEventToNotation,
  matchesKey,
  matchKeySpec,
  panelJumpTarget,
  parseKeyNotation,
  setBindingAvailability,
  setKeyOverrides,
  type KeyContext,
  type KeySpec,
} from "./keys";

/** Minimal parsed-key factory matching what the terminal parser emits. */
function key(partial: Partial<KeyEvent> & { name: string }): KeyEvent {
  return {
    ctrl: false,
    meta: false,
    shift: false,
    option: false,
    sequence: partial.name,
    number: false,
    raw: partial.name,
    eventType: "press",
    source: "raw",
    ...partial,
  } as KeyEvent;
}

// Overrides mutate the live table; never leak them into other tests/files.
// Availability is separate module state that setKeyOverrides({}) deliberately
// does NOT clear, and the parallel runner puts many files in one process.
afterEach(() => {
  expect(setKeyOverrides({})).toEqual([]);
  setBindingAvailability([]);
});

const allBindings = () => Object.values(KEY_BINDINGS).flat();

describe("keymap table ↔ handler map exhaustiveness", () => {
  // The shell's bindingHandlers is defined inside App; extract its ids from
  // source so a typo'd id (dead key / dead handler) fails CI, not a user.
  const appSource = fs.readFileSync(path.join(import.meta.dir, "App.tsx"), "utf8");
  const controllerSources = fs
    .readdirSync(path.join(import.meta.dir, "controllers"))
    .filter((name) => name.endsWith(".ts"))
    .map((name) => fs.readFileSync(path.join(import.meta.dir, "controllers", name), "utf8"))
    .join("\n");
  // Every id PREFIX in use (not every KeyContext: "op" has no context, and
  // "conflict" rows are op.*). A new prefix must be added here or its handlers
  // go unseen and its table rows all report as dead keys.
  const handlerIds = new Set(
    [
      ...(appSource + controllerSources).matchAll(
        /"((?:staging|resolve|plan|filter|cmdlog|pbfiles|pbedit|status|files|worktrees|submodules|branches|remotes|tags|commits|reflog|stash|explorer|search|list|mainSelect|mainSearch|references|review|noteEdit|main|log|global|op|diff)\.[a-zA-Z]+)":/g,
      ),
    ].map((match) => match[1]!),
  );
  const tableIds = new Set(allBindings().map((binding) => binding.id));

  test("every table binding has a handler", () => {
    const dead = [...tableIds].filter((id) => !handlerIds.has(id));
    expect([...dead]).toEqual([]);
  });

  test("every handler id exists in the table", () => {
    const orphaned = [...handlerIds].filter((id) => !tableIds.has(id));
    expect(orphaned).toEqual([]);
  });

  // A title that hand-writes a key rots the moment that key moves — the modal
  // advertised `F` for grep for a whole session after grep became ctrl+g, and
  // `F` had meanwhile become force-checkout. Titles must use {key} + keyId so
  // the display is substituted live.
  test("no help-section title hand-writes a key", () => {
    // Any single-letter/punct token in parens that is not the {key} placeholder
    // (allow the explorer's digit, which is a PANEL_ORDER slot, not a binding).
    const suspicious = HELP_SECTIONS.filter(
      (section) =>
        section.keyId === undefined &&
        section.context !== "explorer" &&
        /\((?!shared)[^)]*\b(?:enter|esc|tab|space|ctrl\+\w|[a-zA-Z@#/\][]) /.test(section.title),
    );
    expect(suspicious.map((section) => section.title)).toEqual([]);
  });

  test("every help-section keyId names a live binding, and its title uses it", () => {
    for (const section of HELP_SECTIONS) {
      if (section.keyId === undefined) {
        continue;
      }
      // A typo'd id would render an EMPTY hint where a key belongs.
      expect(bindingDisplayById(section.keyId)).not.toBe("");
      expect(section.title).toContain("{key}");
    }
  });

  test("every key context has a help section (a new context must not vanish from ?)", () => {
    const covered = new Set(HELP_SECTIONS.map((section) => section.context));
    const missing = Object.keys(KEY_BINDINGS).filter((context) => !covered.has(context as never));
    expect(missing).toEqual([]);
  });

  // The two tests above prove table↔handler parity, NOT reachability. The
  // review list is dispatched by the modal gate, whose `case "review":` walks a
  // HARD-CODED id array — a row with a handler that is missing from that array
  // is a dead key with the whole suite green. That very nearly shipped once
  // (review.send), so the array is pinned here instead of by eye.
  test("the review modal gate dispatches every review binding", () => {
    const gate = appSource.match(/case "review": \{[\s\S]*?for \(const id of \[([\s\S]*?)\]\)/);
    expect(gate).not.toBeNull();
    const dispatched = new Set([...gate![1]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]!));
    // review.back is the gate's own escape branch, not a table walk.
    const expected = KEY_BINDINGS.review
      .map((binding) => binding.id)
      .filter((id) => id !== "review.back");
    expect(expected.filter((id) => !dispatched.has(id))).toEqual([]);
  });
});

describe("matchers", () => {
  // global.quit/help intentionally appear in two contexts; test the global rows.
  const binding = (id: string) =>
    KEY_BINDINGS.global.find((entry) => entry.id === id) ??
    allBindings().find((entry) => entry.id === id)!;

  test("capital letters never trigger their lowercase twin (and vice versa)", () => {
    // Shift+R (refresh/rename) arrives as name "r" + shift; reword (r) must
    // not fire on it, and plain r must not fire refresh (R).
    const shiftR = key({ name: "r", sequence: "R", shift: true });
    const plainR = key({ name: "r", sequence: "r" });
    expect(matchesKey(binding("global.refresh"), shiftR)).toBe(true);
    expect(matchesKey(binding("global.refresh"), plainR)).toBe(false);
    expect(matchesKey(binding("commits.reword"), shiftR)).toBe(false);
    expect(matchesKey(binding("commits.reword"), plainR)).toBe(true);
  });

  test("ctrl+c quits; plain q quits; Q does not", () => {
    expect(matchesKey(binding("global.quit"), key({ name: "c", ctrl: true }))).toBe(true);
    expect(matchesKey(binding("global.quit"), key({ name: "q" }))).toBe(true);
    expect(matchesKey(binding("global.quit"), key({ name: "q", sequence: "Q", shift: true }))).toBe(
      false,
    );
  });

  test("a ctrl binding survives kitty's SHIFTED-codepoint report of ctrl+shift+<letter>", () => {
    // `\x1b[82;6u` parses to name "R" (the shifted codepoint, 82), not "r" +
    // shift. Before the lowercase fold that matched NO spec, so the binding was
    // silently dead on terminals that send this form — probed live: the
    // cherry-pick buffer survived the sequence untouched.
    const shiftedCodepoint = key({ name: "R", ctrl: true, shift: true, sequence: "R" });
    expect(matchesKey(binding("commits.resetPick"), shiftedCodepoint)).toBe(true);
    // The other kitty form (name "r" + shift) and legacy ctrl+r already worked.
    expect(
      matchesKey(binding("commits.resetPick"), key({ name: "r", ctrl: true, shift: true })),
    ).toBe(true);
    expect(matchesKey(binding("commits.resetPick"), key({ name: "r", ctrl: true }))).toBe(true);
  });

  test("main pane half-page accepts both d and ctrl+d", () => {
    expect(matchesKey(binding("main.halfDown"), key({ name: "d" }))).toBe(true);
    expect(matchesKey(binding("main.halfDown"), key({ name: "d", ctrl: true }))).toBe(true);
  });

  test("punctuation matches by sequence, shift-agnostic (? needs shift on US layouts)", () => {
    const helpBinding = binding("global.help");
    expect(matchesKey(helpBinding, key({ name: "/", sequence: "?", shift: true }))).toBe(true);
    expect(matchesKey(helpBinding, key({ name: "?", sequence: "?" }))).toBe(true);
    // shift+] produces a different sequence; the "]" binding must not fire.
    const nextHunk = allBindings().find((entry) => entry.id === "staging.nextHunk")!;
    expect(matchesKey(nextHunk, key({ name: "]", sequence: "}", shift: true }))).toBe(false);
  });

  test("shift+tab is prev panel, plain tab is next panel", () => {
    const shiftTab = key({ name: "tab", shift: true });
    expect(matchesKey(binding("global.prevPanel"), shiftTab)).toBe(true);
    expect(matchesKey(binding("global.nextPanel"), shiftTab)).toBe(false);
    expect(matchesKey(binding("global.nextPanel"), key({ name: "tab" }))).toBe(true);
  });

  test("enter/escape/arrows tolerate stray modifier bits (kitty shift+enter)", () => {
    // Shift+Enter must still open the hunk editor; alt+Esc must still go back.
    const editHunks = allBindings().find((entry) => entry.id === "files.editHunks")!;
    expect(matchesKey(editHunks, key({ name: "return", shift: true }))).toBe(true);
    const back = allBindings().find((entry) => entry.id === "main.back")!;
    expect(matchesKey(back, key({ name: "escape", meta: true }))).toBe(true);
    const down = allBindings().find((entry) => entry.id === "list.down")!;
    expect(matchesKey(down, key({ name: "down", shift: true }))).toBe(true);
    expect(matchesKey(down, key({ name: "down", option: true }))).toBe(true);
    // tab stays exact — its shifted twin is a distinct binding.
    expect(matchesKey(binding("global.nextPanel"), key({ name: "tab", ctrl: true }))).toBe(false);
  });

  // The tolerance above means TWO rows match shift+↓ (list.down by tolerance,
  // list.rangeDown exactly), so ROW ORDER is what decides — and it decided
  // wrong until the range rows moved to the head of the list context: extending
  // a range by shifted arrow, lazygit's own gesture, never worked here. The
  // invariant is about dispatch, so assert it there and not on the matcher.
  test("shift+arrow reaches the range rows; plain arrow still navigates", () => {
    const panel = {
      staging: false,
      focus: "files" as const,
      mainIsLog: false,
      mainIsReferences: false,
      inConflict: false,
    };
    const firstMatch = (state: Parameters<typeof contextChain>[0], event: KeyEvent) => {
      for (const context of contextChain(state)) {
        for (const binding of KEY_BINDINGS[context]) {
          if (binding.keys.length > 0 && matchesKey(binding, event)) {
            return binding.id;
          }
        }
      }
      return "nothing";
    };
    expect(firstMatch(panel, key({ name: "down", shift: true }))).toBe("list.rangeDown");
    expect(firstMatch(panel, key({ name: "up", shift: true }))).toBe("list.rangeUp");
    expect(firstMatch(panel, key({ name: "down" }))).toBe("list.down");
    // …and the tolerance the reorder preserved: shift+↓ still scrolls the main
    // pane and the staging editor, as it did before the range rows existed.
    expect(firstMatch({ ...panel, focus: "main" }, key({ name: "down", shift: true }))).toBe(
      "main.down",
    );
    expect(firstMatch({ ...panel, staging: true }, key({ name: "down", shift: true }))).toBe(
      "staging.down",
    );
  });

  test("an alt special matches option/meta arrows, not plain or ctrl+option", () => {
    // commits.moveUp carries alt+↑; the alt spec demands the alt bit and no ctrl.
    const moveUp = allBindings().find((entry) => entry.id === "commits.moveUp")!;
    expect(matchesKey(moveUp, key({ name: "up", option: true }))).toBe(true);
    expect(matchesKey(moveUp, key({ name: "up", meta: true }))).toBe(true);
    // Plain ↑ must not fire it (that stays list navigation), nor ctrl+option.
    expect(matchesKey(moveUp, key({ name: "up" }))).toBe(false);
    expect(matchesKey(moveUp, key({ name: "up", option: true, ctrl: true }))).toBe(false);
    // ctrl+k is the other spec on the same binding (kitty-protocol path).
    expect(matchesKey(moveUp, key({ name: "k", ctrl: true }))).toBe(true);
    // A plain sp("up") binding still TOLERATES the option bit (existing rule) —
    // dispatch precedence, not the matcher, keeps alt+↑ off list nav.
    const listUp = KEY_BINDINGS.list.find((entry) => entry.id === "list.up")!;
    expect(matchesKey(listUp, key({ name: "up", option: true }))).toBe(true);
  });

  test("alt spec displays as alt+↑ once the curated string is cleared", () => {
    // An override clears display, so bindingDisplay derives from the primary
    // spec — exercising displayKeySpec's alt branch.
    expect(setKeyOverrides({ "commits.moveUp": "<a-up>" })).toEqual([]);
    const moveUp = KEY_BINDINGS.commits.find((entry) => entry.id === "commits.moveUp")!;
    expect(bindingDisplay(moveUp)).toBe("alt+↑");
  });
});

describe("parseKeyNotation", () => {
  test("chars, case, angle notation, and aliases", () => {
    expect(parseKeyNotation("x")).toEqual([{ char: "x" }]);
    expect(parseKeyNotation("X")).toEqual([{ char: "x", shift: true }]);
    expect(parseKeyNotation("?")).toEqual([{ char: "?" }]);
    expect(parseKeyNotation("<c-s>")).toEqual([{ char: "s", ctrl: true }]);
    expect(parseKeyNotation("<enter>")).toEqual([{ special: "enter" }]);
    expect(parseKeyNotation("<esc>")).toEqual([{ special: "escape" }]);
    expect(parseKeyNotation("<s-tab>")).toEqual([{ special: "tab", shift: true }]);
    expect(parseKeyNotation("j,<down>")).toEqual([{ char: "j" }, { special: "down" }]);
    expect(parseKeyNotation("<comma>")).toEqual([{ char: "," }]);
    // The footer displays "pgdn"; the notation must accept what the app shows.
    expect(parseKeyNotation("<pgdn>")).toEqual([{ special: "pagedown" }]);
    expect(parseKeyNotation("<pgdown>")).toEqual([{ special: "pagedown" }]);
    expect(parseKeyNotation("<a-up>")).toEqual([{ special: "up", alt: true }]);
    expect(parseKeyNotation("<a-down>")).toEqual([{ special: "down", alt: true }]);
    expect(parseKeyNotation("<disabled>")).toBe("disabled");
  });

  test("rejects what it does not understand", () => {
    for (const bad of ["", " ", "xy", "<c-enter>", "<c-1>", "<bogus>", "ctrl+s", "x,,y"]) {
      expect(parseKeyNotation(bad)).toBeNull();
    }
    // Terminals alias these ctrl combos to tab/return/backspace/linefeed; a
    // binding on them would validate but never fire, so they are rejected.
    for (const dead of ["<c-i>", "<c-m>", "<c-h>", "<c-j>"]) {
      expect(parseKeyNotation(dead)).toBeNull();
    }
    // alt is specials-only: option+letter types unicode, so <a-x> is refused.
    expect(parseKeyNotation("<a-x>")).toBeNull();
  });
});

describe("setKeyOverrides", () => {
  const filesChain = contextChain({
    staging: false,
    focus: "files",
    mainIsLog: false,
    mainIsReferences: false,
    inConflict: false,
  });

  test("rebinds dispatch, display, and footer together", () => {
    expect(setKeyOverrides({ "files.stage": "x" })).toEqual([]);
    const stage = KEY_BINDINGS.files.find((entry) => entry.id === "files.stage")!;
    expect(matchesKey(stage, key({ name: "x" }))).toBe(true);
    expect(matchesKey(stage, key({ name: "space", sequence: " " }))).toBe(false);
    expect(bindingDisplay(stage)).toBe("x");
    const hint = footerHints(filesChain).find((entry) => entry.label === "stage/unstage");
    expect(hint?.keys).toBe("x");
  });

  test("<disabled> unbinds the key and hides the hint", () => {
    expect(setKeyOverrides({ "files.stash": "<disabled>" })).toEqual([]);
    const stash = KEY_BINDINGS.files.find((entry) => entry.id === "files.stash")!;
    expect(matchesKey(stash, key({ name: "s" }))).toBe(false);
    expect(footerHints(filesChain).some((entry) => entry.label === "stash")).toBe(false);
  });

  test("any error leaves the defaults fully untouched", () => {
    const errors = setKeyOverrides({
      "files.stage": "x",
      "files.bogus": "y",
      "files.discard": "<nope>",
    });
    expect(errors).toHaveLength(2);
    const stage = KEY_BINDINGS.files.find((entry) => entry.id === "files.stage")!;
    expect(matchesKey(stage, key({ name: "space", sequence: " " }))).toBe(true);
    expect(matchesKey(stage, key({ name: "x" }))).toBe(false);
  });

  test("a twinned id is overridden in every context that carries it", () => {
    expect(setKeyOverrides({ "global.quit": "<c-q>" })).toEqual([]);
    const ctrlQ = key({ name: "q", ctrl: true });
    const globalQuit = KEY_BINDINGS.global.find((entry) => entry.id === "global.quit")!;
    const stagingQuit = KEY_BINDINGS.staging.find((entry) => entry.id === "global.quit")!;
    expect(matchesKey(globalQuit, ctrlQ)).toBe(true);
    expect(matchesKey(stagingQuit, ctrlQ)).toBe(true);
    expect(matchesKey(globalQuit, key({ name: "q" }))).toBe(false);
  });

  test("each call starts from defaults (no override stacking)", () => {
    expect(setKeyOverrides({ "files.stage": "x" })).toEqual([]);
    expect(setKeyOverrides({ "files.discard": "D" })).toEqual([]);
    const stage = KEY_BINDINGS.files.find((entry) => entry.id === "files.stage")!;
    expect(matchesKey(stage, key({ name: "space", sequence: " " }))).toBe(true);
  });

  // The multi-context rows (screenModeRows) are a FACTORY for exactly this: a
  // shared module-level object would keep the override after its removal,
  // because applyKeyTable assigns through to `binding.keys` and
  // buildKeyBindings never rebuilds a module const. Reverting to a shared row
  // passes every other test in this file.
  test("a row spread into many contexts reverts in EVERY context", () => {
    expect(setKeyOverrides({ "global.nextScreenMode": "y" })).toEqual([]);
    expect(setKeyOverrides({})).toEqual([]);
    const plus = key({ name: "+", sequence: "+" });
    for (const context of ["global", "staging", "mainSelect", "cmdlog"] as const) {
      const row = KEY_BINDINGS[context].find((entry) => entry.id === "global.nextScreenMode")!;
      expect(matchesKey(row, plus)).toBe(true);
      expect(matchesKey(row, key({ name: "y" }))).toBe(false);
    }
  });

  test("non-string values are loud errors, not silently dropped", () => {
    const errors = setKeyOverrides({ "files.stage": 5 });
    expect(errors).toEqual(['key for "files.stage" must be a string']);
    const stage = KEY_BINDINGS.files.find((entry) => entry.id === "files.stage")!;
    expect(matchesKey(stage, key({ name: "space", sequence: " " }))).toBe(true);
  });

  test("panelJumpTarget follows global.jump overrides (spec position = panel)", () => {
    expect(panelJumpTarget(key({ name: "3" }))).toBe("branches");
    expect(setKeyOverrides({ "global.jump": "q,w,e" })).toEqual([]);
    expect(panelJumpTarget(key({ name: "3" }))).toBeNull();
    expect(panelJumpTarget(key({ name: "q" }))).toBe("status");
    expect(panelJumpTarget(key({ name: "e" }))).toBe("branches");
    expect(panelJumpTarget(key({ name: "r" }))).toBeNull();
  });
});

describe("setBindingAvailability", () => {
  const reviewSend = () => KEY_BINDINGS.review.find((entry) => entry.id === "review.send")!;

  test("an unavailable binding is unmatchable, hint-less, and off the keys tab", () => {
    // Available first, so nothing below passes vacuously.
    expect(matchesKey(reviewSend(), key({ name: "s" }))).toBe(true);
    expect(allBindingIds()).toContain("review.send");

    setBindingAvailability(["review.send"]);
    expect(matchesKey(reviewSend(), key({ name: "s" }))).toBe(false);
    expect(bindingHints(["review.copy", "review.send"]).map((hint) => hint.id)).toEqual([
      "review.copy",
    ]);
    // Otherwise the settings keys tab lists a blank, rebindable row for a verb
    // this machine cannot run, and a key recorded onto it silently evaporates
    // on the next table rebuild.
    expect(allBindingIds()).not.toContain("review.send");
  });

  test("availability survives a later setKeyOverrides, which cannot resurrect it", () => {
    setBindingAvailability(["review.send"]);
    // useSettingsModal calls setKeyOverrides on EVERY recorded key and on each
    // config reload — an unrelated rebind must not re-advertise a dead key.
    expect(setKeyOverrides({ "files.stage": "x" })).toEqual([]);
    expect(matchesKey(reviewSend(), key({ name: "s" }))).toBe(false);
    expect(bindingHints(["review.send"])).toEqual([]);
    expect(allBindingIds()).not.toContain("review.send");

    // …and an override AIMED at the unavailable id loses: availability is
    // applied AFTER the overrides, so config can never bind what the running
    // environment cannot serve.
    expect(setKeyOverrides({ "review.send": "S" })).toEqual([]);
    expect(reviewSend().keys).toEqual([]);
    expect(matchesKey(reviewSend(), key({ name: "S", shift: true }))).toBe(false);

    // Clearing availability restores the default, not the override's key: the
    // override is still live underneath.
    setBindingAvailability([]);
    expect(matchesKey(reviewSend(), key({ name: "S", shift: true }))).toBe(true);
  });
});

describe("contextChain", () => {
  test("staging is isolated except during conflicts", () => {
    expect(
      contextChain({
        staging: true,
        focus: "main",
        mainIsLog: false,
        mainIsReferences: false,
        inConflict: false,
      }),
    ).toEqual(["staging"]);
    expect(
      contextChain({
        staging: true,
        focus: "main",
        mainIsLog: false,
        mainIsReferences: false,
        inConflict: true,
      }),
    ).toEqual(["conflict", "staging"]);
  });

  test("side panels get their own context, shared list nav, then global", () => {
    expect(
      contextChain({
        staging: false,
        focus: "files",
        mainIsLog: false,
        mainIsReferences: false,
        inConflict: false,
      }),
    ).toEqual(["files", "list", "global"]);
    // Status is no exception since it acquired a binding: its own context must
    // precede "list", or its Enter would never outrank list.open's focus-diff.
    expect(
      contextChain({
        staging: false,
        focus: "status",
        mainIsLog: false,
        mainIsReferences: false,
        inConflict: false,
      }),
    ).toEqual(["status", "list", "global"]);
  });

  test("main pane becomes the log context when a branch log is shown", () => {
    expect(
      contextChain({
        staging: false,
        focus: "main",
        mainIsLog: true,
        mainIsReferences: false,
        inConflict: false,
      }),
    ).toEqual(["log", "global"]);
  });

  test("main pane becomes the references context when a references list is shown", () => {
    expect(
      contextChain({
        staging: false,
        focus: "main",
        mainIsLog: false,
        mainIsReferences: true,
        inConflict: false,
      }),
    ).toEqual(["references", "global"]);
  });

  test("a focused filter input isolates the whole chain", () => {
    const chain = contextChain({
      staging: false,
      focus: "files",
      mainIsLog: false,
      mainIsReferences: false,
      inConflict: false,
      filterEditing: true,
    });
    expect(chain).toEqual(["filter"]);
    const hints = footerHints(chain);
    expect(hints.map((hint) => hint.label)).toEqual(["apply", "clear"]);
  });
});

describe("footerHints (the footer can never lie)", () => {
  test("staging footer does not advertise q as quit (staging.back consumes q)", () => {
    const hints = footerHints(
      contextChain({
        staging: true,
        focus: "main",
        mainIsLog: false,
        mainIsReferences: false,
        inConflict: false,
      }),
    );
    const quit = hints.find((hint) => hint.keys === "q");
    expect(quit).toBeUndefined();
    expect(hints.some((hint) => hint.label === "back")).toBe(true);
  });

  test("during conflicts the ops menu is advertised and panel verbs keep their meaning", () => {
    const hints = footerHints(
      contextChain({
        staging: false,
        focus: "commits",
        mainIsLog: false,
        mainIsReferences: false,
        inConflict: true,
      }),
    );
    const menu = hints.filter((hint) => hint.keys === "m");
    expect(menu).toHaveLength(1);
    expect(menu[0]!.label).toBe("merge/rebase options");
    // The REASON the verbs moved inside the menu (lazygit's shape): a paused
    // operation must not repurpose a panel key. s stayed squash; it used to
    // become "skip a commit" here, on the same finger that stashes in files.
    expect(hints.find((hint) => hint.keys.split("/")[0] === "s")?.label).toBe("squash");
  });

  test("a more specific context's key shadows the same key from later contexts", () => {
    // files claims space; list/global must not re-advertise it.
    const hints = footerHints(
      contextChain({
        staging: false,
        focus: "files",
        mainIsLog: false,
        mainIsReferences: false,
        inConflict: false,
      }),
    );
    expect(hints.filter((hint) => hint.keys === "space")).toHaveLength(1);
    expect(hints.find((hint) => hint.keys === "space")!.label).toBe("stage/unstage");
  });

  test("partially shadowed multi-key bindings still advertise their free keys", () => {
    // files.editHunks claims enter; list.open's 0 (lazygit's focusMainView)
    // must stay in the footer so keyboard-only users can discover "focus diff"
    // (required before w hops) — l/→ moved to panel navigation.
    const hints = footerHints(
      contextChain({
        staging: false,
        focus: "files",
        mainIsLog: false,
        mainIsReferences: false,
        inConflict: false,
      }),
    );
    expect(hints.find((hint) => hint.label === "edit hunks")?.keys).toBe("enter");
    const focusDiff = hints.find((hint) => hint.id === "list.open");
    expect(focusDiff).toBeDefined();
    expect(focusDiff!.label).toBe("focus diff");
    expect(focusDiff!.keys).toContain("0");
    expect(focusDiff!.keys).not.toMatch(/enter/i);
  });

  test("the status panel advertises its enter — the switcher's discoverability", () => {
    // The second entry point exists to be SEEN (the global <c-r> row is
    // footer: false); a silent footer would leave it as good as unbound.
    const hints = footerHints(
      contextChain({
        staging: false,
        focus: "status",
        mainIsLog: false,
        mainIsReferences: false,
        inConflict: false,
      }),
    );
    const recent = hints.find((hint) => hint.id === "status.recentRepos");
    expect(recent).toBeDefined();
    expect(recent!.keys).toBe("enter");
    expect(recent!.label).toBe("recent repos");
    // …and list.open, whose enter it claims, keeps advertising its free key.
    const focusDiff = hints.find((hint) => hint.id === "list.open");
    expect(focusDiff?.keys).toBe("0");
    expect(focusDiff?.keys).not.toMatch(/enter/i);
  });
});

describe("keyEventToNotation", () => {
  /** The law the recorder depends on: what we write, the parser reads back
   *  as a spec that matches the original event. */
  function roundTrips(event: KeyEvent) {
    const notation = keyEventToNotation(event);
    expect(notation).not.toBeNull();
    const specs = parseKeyNotation(notation!);
    expect(specs).not.toBeNull();
    expect(specs).not.toBe("disabled");
    expect((specs as KeySpec[]).length).toBe(1);
    expect(matchKeySpec((specs as KeySpec[])[0]!, event)).toBe(true);
    return notation!;
  }

  test("plain letters, digits, and punctuation round-trip as bare atoms", () => {
    for (let code = 0x21; code <= 0x7e; code += 1) {
      const char = String.fromCharCode(code);
      if (/^[A-Z]$/.test(char) || char === ",") {
        continue; // covered below with their own spellings
      }
      const notation = roundTrips(key({ name: char.toLowerCase(), sequence: char }));
      expect(notation).toBe(char);
    }
  });

  test("shifted letters round-trip as uppercase atoms", () => {
    expect(roundTrips(key({ name: "x", sequence: "X", shift: true }))).toBe("X");
    // Some terminals report only the uppercase sequence without the flag.
    expect(roundTrips(key({ name: "x", sequence: "X" }))).toBe("X");
  });

  test("comma needs its angle spelling (bare comma is the alias separator)", () => {
    expect(roundTrips(key({ name: ",", sequence: "," }))).toBe("<comma>");
  });

  test("ctrl+letter round-trips; terminal-aliased ctrl combos are refused", () => {
    expect(roundTrips(key({ name: "s", ctrl: true }))).toBe("<c-s>");
    for (const aliased of ["i", "m", "h", "j"]) {
      expect(keyEventToNotation(key({ name: aliased, ctrl: true }))).toBeNull();
    }
  });

  test("specials and shifted specials round-trip", () => {
    expect(roundTrips(key({ name: "tab", sequence: "\t" }))).toBe("<tab>");
    expect(roundTrips(key({ name: "tab", sequence: "\t", shift: true }))).toBe("<s-tab>");
    expect(roundTrips(key({ name: "space", sequence: " " }))).toBe("<space>");
    expect(roundTrips(key({ name: "return", sequence: "\r" }))).toBe("<enter>");
    expect(roundTrips(key({ name: "pageup" }))).toBe("<pgup>");
    expect(roundTrips(key({ name: "pagedown" }))).toBe("<pgdn>");
    for (const arrow of ["up", "down", "left", "right"]) {
      expect(roundTrips(key({ name: arrow }))).toBe(`<${arrow}>`);
    }
  });

  test("inexpressible events are refused, never mis-serialized", () => {
    expect(keyEventToNotation(key({ name: "x", meta: true }))).toBeNull();
    expect(keyEventToNotation(key({ name: "x", option: true }))).toBeNull();
    expect(keyEventToNotation(key({ name: "tab", sequence: "\t", ctrl: true }))).toBeNull();
    expect(keyEventToNotation(key({ name: "é", sequence: "é" }))).toBeNull();
    expect(keyEventToNotation(key({ name: "f1", sequence: "" }))).toBeNull();
  });
});

describe("primary binding selection (multi-context ids)", () => {
  test("global.quit displays its FULL definition, not the filter context's ctrl+c copy", () => {
    // The filter context narrows global.quit to ctrl+c so plain q stays
    // typeable; the keys tab and hints must still call quit "q".
    expect(bindingDisplayById("global.quit")).toBe("q");
  });

  test("allBindingIds files multi-context ids at their primary row, deduped", () => {
    const ids = allBindingIds();
    expect(new Set(ids).size).toBe(ids.length);
    // global.quit lists among the global rows, not among the filter rows.
    expect(ids.indexOf("global.quit")).toBeGreaterThan(ids.indexOf("global.settings"));
    expect(ids.indexOf("global.quit")).toBeGreaterThan(ids.indexOf("filter.dismiss"));
  });

  test("recording an override never re-sorts the list or migrates the display", () => {
    const before = allBindingIds();
    // An override rewrites EVERY copy of the id to the same keys — the tie
    // must not let the narrowed filter-context copy become primary.
    expect(setKeyOverrides({ "global.quit": "Z" })).toEqual([]);
    try {
      expect(allBindingIds()).toEqual(before);
      expect(bindingDisplayById("global.quit")).toBe("Z");
    } finally {
      expect(setKeyOverrides({})).toEqual([]);
    }
  });
});

/**
 * A binding is UNREACHABLE when every one of its keys is claimed by an
 * earlier binding in the same dispatch chain (contextChain runs panel → list →
 * global, most specific first). Shadowing is a designed feature — a panel is
 * meant to be able to claim a key for its own verb, and lazygit's per-view
 * bindings shadow its globals identically — but a shadow nobody weighed is a
 * dead binding, and NOTHING in the running app reveals one: footerHints drops
 * a fully-shadowed row precisely so the footer can never advertise a key that
 * does something else. Two shipped in the binary before this test existed:
 * files.viewFile buried list.rangeToggle on `v` (files is the one panel with
 * rangeSelect: true, so a range could be extended with J/K but never anchored)
 * and branches.forceCheckout / commits.createFixup buried global.grep on `F`.
 *
 * PARTIAL shadowing stays legal and is load-bearing: list.open survives in
 * files because files.editHunks takes only its enter, leaving 0.
 */
describe("no binding is unreachable (dispatch shadowing)", () => {
  type ChainState = Parameters<typeof contextChain>[0];

  const PANEL_STATE: ChainState = {
    staging: false,
    focus: "files",
    mainIsLog: false,
    mainIsReferences: false,
    inConflict: false,
  };

  const STATES: Array<{ label: string; state: ChainState }> = [
    ...ALL_PANELS.map((panel) => ({
      label: panel,
      state: { ...PANEL_STATE, focus: panel },
    })),
    { label: "main", state: { ...PANEL_STATE, focus: "main" } },
    { label: "main:log", state: { ...PANEL_STATE, focus: "main", mainIsLog: true } },
    { label: "main:refs", state: { ...PANEL_STATE, focus: "main", mainIsReferences: true } },
    { label: "staging", state: { ...PANEL_STATE, staging: true } },
    { label: "resolve", state: { ...PANEL_STATE, resolve: true } },
    { label: "plan", state: { ...PANEL_STATE, plan: true } },
    { label: "pbfiles", state: { ...PANEL_STATE, patchPicker: true } },
    { label: "pbedit", state: { ...PANEL_STATE, patchEdit: true } },
    { label: "cmdlog", state: { ...PANEL_STATE, cmdlogFocused: true } },
    { label: "mainSelect", state: { ...PANEL_STATE, mainSelect: true } },
    { label: "filter", state: { ...PANEL_STATE, filterEditing: true } },
    { label: "mainSearch", state: { ...PANEL_STATE, mainSearchEditing: true } },
    { label: "noteEdit", state: { ...PANEL_STATE, composing: true } },
  ];
  // Every state again with an operation paused, which prepends `conflict`.
  const ALL_STATES = [
    ...STATES,
    ...STATES.map(({ label, state }) => ({
      label: `${label}+conflict`,
      state: { ...state, inConflict: true },
    })),
  ];

  /** Canonical identity for one spec — for labelling, never for collision. */
  const specKey = (spec: KeySpec): string =>
    "special" in spec
      ? `<${spec.special}${spec.shift ? "+shift" : ""}${spec.alt ? "+alt" : ""}>`
      : `${spec.ctrl ? "ctrl+" : ""}${spec.shift ? "shift+" : ""}${spec.char}`;

  /**
   * The EVENT a spec is meant to catch. Collision must be judged by running the
   * real matcher over this, not by comparing spec identity: matchKeySpec
   * tolerates stray modifier bits on most specials, so `<enter>` also answers
   * shift+enter and would bury a `<s-enter>` row that no identity comparison
   * can see. That is exactly how shift+↓ stayed dead behind list.down.
   */
  const eventFor = (spec: KeySpec): KeyEvent =>
    "special" in spec
      ? key({
          name: spec.special,
          sequence: spec.special === "space" ? " " : spec.special,
          ...(spec.shift ? { shift: true } : {}),
          ...(spec.alt ? { option: true } : {}),
        })
      : key({
          name: spec.char,
          sequence: spec.shift ? spec.char.toUpperCase() : spec.char,
          ...(spec.ctrl ? { ctrl: true } : {}),
          ...(spec.shift ? { shift: true } : {}),
        });

  /**
   * Shadows that ARE the design, each with the reason it is not a bug. Format
   * is `${state}:${buried id}`. Kept as data so adding one is a decision
   * someone wrote down, not a silence.
   */
  const INTENDED = new Map<string, string>([
    // lazygit ships the identical clash in the identical panel.
    ["branches:global.commit", "branches c = checkout-by-name (lazygit's c)"],
    ["branches:global.refresh", "branches R = rename (lazygit's R)"],
    ["commits:global.amend", "commits A = amend-into (lazygit's A)"],
    ["commits:global.recentRepos", "commits <c-r> = reset picks (lazygit's <c-r>)"],
    ["reflog:global.recentRepos", "reflog <c-r> = reset picks (lazygit's <c-r>)"],
    // Stage's own, deliberate.
    ["reflog:global.commit", "reflog c = cherry-pick; commit stays on every other panel"],
    ["commits:list.yank", "commits y = its own sha/range yank, richer than the registry one"],
    ["main:global.nextPanel", "main tab = LSP jump-forward; shift+tab still cycles panels"],
    ["main:log:global.recentRepos", "the log view carries the reset-picks row, as commits does"],
    // ── REVIEW ME (KEYBIND.md K-list): stage-specific, no lazygit precedent.
    [
      "commits:global.patchOptions",
      "commits <c-p> = build patch, so the patch OPTIONS menu is unreachable from the very panel that starts a patch",
    ],
  ]);

  test("every binding is reachable in some dispatch chain, or intended", () => {
    const dead = new Set<string>();
    const hit = new Set<string>();
    for (const { label, state } of ALL_STATES) {
      const chain = contextChain(state);
      // Every row seen so far, in dispatch order — a later row is buried when an
      // EARLIER one matches the event its own spec is meant to catch.
      const seen: Array<{ id: string; binding: (typeof KEY_BINDINGS)[KeyContext][number] }> = [];
      const claimedBy = new Map<string, { id: string; context: KeyContext }>();
      for (const context of chain) {
        for (const binding of KEY_BINDINGS[context]) {
          // Empty keys is the `<disabled>` / unavailable-host state, not a shadow.
          if (binding.keys.length === 0) {
            continue;
          }
          const free = binding.keys.filter((spec) => {
            const event = eventFor(spec);
            const owner = seen.find(
              (earlier) => earlier.id !== binding.id && matchesKey(earlier.binding, event),
            );
            if (owner !== undefined) {
              claimedBy.set(specKey(spec), { id: owner.id, context });
            }
            return owner === undefined;
          });
          if (free.length === 0) {
            // A paused op only ADDS conflict claims, so the +conflict twin of
            // a state is the same shadow: one entry covers both. There is no
            // blanket allowance for the conflict context — it holds ONE key
            // (op.menu on m) and buries nothing, which is the point of putting
            // continue/abort/skip inside the menu. If a bare verb ever moves
            // back into that context, this fails and forces the decision again.
            const entry = `${label.replace("+conflict", "")}:${binding.id}`;
            hit.add(entry);
            if (!INTENDED.has(entry)) {
              dead.add(`${entry} (buried by ${claimedBy.get(specKey(binding.keys[0]!))?.id})`);
            }
          }
          seen.push({ id: binding.id, binding });
        }
      }
    }
    expect([...dead]).toEqual([]);
    // …and the list cannot rot: an entry that stopped being shadowed must go,
    // or the next real collision could hide behind a stale exemption.
    expect([...INTENDED.keys()].filter((entry) => !hit.has(entry))).toEqual([]);
  });
});
