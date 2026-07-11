import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { KeyEvent } from "@opentui/core";
import { KEY_BINDINGS, contextChain, footerHints } from "./keys";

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

const allBindings = Object.values(KEY_BINDINGS).flat();

describe("keymap table ↔ handler map exhaustiveness", () => {
  // The shell's bindingHandlers is defined inside App; extract its ids from
  // source so a typo'd id (dead key / dead handler) fails CI, not a user.
  const appSource = fs.readFileSync(path.join(import.meta.dir, "App.tsx"), "utf8");
  const controllerSources = fs
    .readdirSync(path.join(import.meta.dir, "controllers"))
    .filter((name) => name.endsWith(".ts"))
    .map((name) => fs.readFileSync(path.join(import.meta.dir, "controllers", name), "utf8"))
    .join("\n");
  const handlerIds = new Set(
    [
      ...(appSource + controllerSources).matchAll(
        /"((?:staging|files|branches|commits|stash|list|main|log|global|op)\.[a-zA-Z]+)":/g,
      ),
    ].map((match) => match[1]!),
  );
  const tableIds = new Set(allBindings.map((binding) => binding.id));

  test("every table binding has a handler", () => {
    const dead = [...tableIds].filter((id) => !handlerIds.has(id));
    expect(dead).toEqual([]);
  });

  test("every handler id exists in the table", () => {
    const orphaned = [...handlerIds].filter((id) => !tableIds.has(id));
    expect(orphaned).toEqual([]);
  });
});

describe("matchers", () => {
  // global.quit/help intentionally appear in two contexts; test the global rows.
  const binding = (id: string) =>
    KEY_BINDINGS.global.find((entry) => entry.id === id) ??
    allBindings.find((entry) => entry.id === id)!;

  test("capital letters never trigger their lowercase twin", () => {
    // Shift+R (reword/rename) arrives as name "r" + shift; refresh must not fire.
    const shiftR = key({ name: "r", sequence: "R", shift: true });
    expect(binding("global.refresh").match(shiftR)).toBe(false);
    expect(binding("commits.reword").match(shiftR)).toBe(true);
  });

  test("ctrl+c quits; plain q quits; Q does not", () => {
    expect(binding("global.quit").match(key({ name: "c", ctrl: true }))).toBe(true);
    expect(binding("global.quit").match(key({ name: "q" }))).toBe(true);
    expect(binding("global.quit").match(key({ name: "q", sequence: "Q", shift: true }))).toBe(
      false,
    );
  });

  test("main pane half-page accepts both d and ctrl+d", () => {
    expect(binding("main.halfDown").match(key({ name: "d" }))).toBe(true);
    expect(binding("main.halfDown").match(key({ name: "d", ctrl: true }))).toBe(true);
  });
});

describe("contextChain", () => {
  test("staging is isolated except during conflicts", () => {
    expect(
      contextChain({ staging: true, focus: "main", mainIsLog: false, inConflict: false }),
    ).toEqual(["staging"]);
    expect(
      contextChain({ staging: true, focus: "main", mainIsLog: false, inConflict: true }),
    ).toEqual(["conflict", "staging"]);
  });

  test("side panels get their own context, shared list nav, then global", () => {
    expect(
      contextChain({ staging: false, focus: "files", mainIsLog: false, inConflict: false }),
    ).toEqual(["files", "list", "global"]);
    expect(
      contextChain({ staging: false, focus: "status", mainIsLog: false, inConflict: false }),
    ).toEqual(["list", "global"]);
  });

  test("main pane becomes the log context when a branch log is shown", () => {
    expect(
      contextChain({ staging: false, focus: "main", mainIsLog: true, inConflict: false }),
    ).toEqual(["log", "global"]);
  });
});

describe("footerHints (the footer can never lie)", () => {
  test("staging footer does not advertise q as quit (staging.back claims q)", () => {
    const hints = footerHints(
      contextChain({ staging: true, focus: "main", mainIsLog: false, inConflict: false }),
    );
    const quit = hints.find((hint) => hint.keys === "q");
    expect(quit).toBeUndefined();
    expect(hints.some((hint) => hint.label === "back")).toBe(true);
  });

  test("during conflicts, x means abort and panel x hints are suppressed", () => {
    const hints = footerHints(
      contextChain({ staging: false, focus: "commits", mainIsLog: false, inConflict: true }),
    );
    const xHints = hints.filter((hint) => hint.keys.split("/")[0] === "x");
    expect(xHints).toHaveLength(1);
    expect(xHints[0]!.label).toBe("abort");
  });

  test("a more specific context's key shadows the same key from later contexts", () => {
    // files claims space; list/global must not re-advertise it.
    const hints = footerHints(
      contextChain({ staging: false, focus: "files", mainIsLog: false, inConflict: false }),
    );
    expect(hints.filter((hint) => hint.keys === "space")).toHaveLength(1);
    expect(hints.find((hint) => hint.keys === "space")!.label).toBe("stage/unstage");
  });
});
