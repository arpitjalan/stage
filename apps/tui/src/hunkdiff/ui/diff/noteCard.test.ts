// STAGE: stage-authored tests for the inline review card's line builder.
import { describe, expect, test } from "bun:test";
import { resolveSplitPaneWidths } from "./codeColumns";
import {
  NOTE_CARD_DOCK_MIN_WIDTH,
  NOTE_CARD_NARROW_WIDTH,
  NOTE_CARD_PREFIX,
  NOTE_CARD_PREFIX_NARROW,
  noteCardLayout,
  noteCardLines,
} from "./noteCard";

// Derived, never hardcoded: the rail narrows on small panes and a split card
// docks to one pane, so a test that assumed the wide full-width indent would
// silently stop testing the width it names.
const TEXT_WIDTH = (width: number, layout: "split" | "stack" = "stack") =>
  noteCardLayout(width, layout).textWidth;

describe("noteCardLines", () => {
  test("joins the label and the body on one line when it fits", () => {
    expect(noteCardLines("42-43", "off-by-one", 60, "stack")).toEqual(["42-43 · off-by-one"]);
  });

  test("an empty body renders the label alone, never a dangling separator", () => {
    expect(noteCardLines("7", "", 60, "stack")).toEqual(["7"]);
    expect(noteCardLines("7", "   ", 60, "stack")).toEqual(["7"]);
  });

  test("wraps at word boundaries inside the width the prefix leaves", () => {
    const lines = noteCardLines("42-43", "the old loop covered every element here", 30, "stack");
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) {
      expect(line.length).toBeLessThanOrEqual(TEXT_WIDTH(30));
    }
    expect(lines.join(" ")).toBe("42-43 · the old loop covered every element here");
  });

  test("a word longer than the line hard-breaks instead of overflowing", () => {
    const needle = "x".repeat(40);
    const lines = noteCardLines("1", needle, 20, "stack");
    for (const line of lines) {
      expect(line.length).toBeLessThanOrEqual(TEXT_WIDTH(20));
    }
    expect(lines.join("")).toBe(`1 · ${needle}`);
  });

  test("text exactly one line wide stays one line", () => {
    const width = 30;
    const body = "b".repeat(TEXT_WIDTH(width) - "1 · ".length);
    expect(noteCardLines("1", body, width, "stack")).toEqual([`1 · ${body}`]);
    expect(noteCardLines("1", `${body}c`, width, "stack")).toHaveLength(2);
  });

  test("body newlines start new lines", () => {
    expect(noteCardLines("9", "first\nsecond", 60, "stack")).toEqual(["9 · first", "second"]);
  });

  test("a narrow pane drops the indent, and still never overflows", () => {
    // hunk's `clamp(preferred, 28, …)` minimum card width is deliberately NOT
    // copied: their card is a positioned box, ours is inline rows clipped by a
    // full-width box, so an over-wide line would LOSE the reviewer's words.
    // Narrowing the rail buys the room instead — more text per line, nothing
    // clipped.
    const body = "the boundary case is inverted here and needs a guard";
    const narrow = noteCardLines("42", body, 24, "stack");
    const wide = noteCardLines("42", body, 60, "stack");
    // Named, not inferred: pin the threshold itself so moving it is a failure.
    expect(noteCardLayout(NOTE_CARD_NARROW_WIDTH - 1, "stack").prefix).toBe(
      NOTE_CARD_PREFIX_NARROW,
    );
    expect(noteCardLayout(NOTE_CARD_NARROW_WIDTH, "stack").prefix).toBe(NOTE_CARD_PREFIX);
    for (const [width, lines] of [
      [24, narrow],
      [60, wide],
    ] as const) {
      for (const line of lines) {
        expect(line.length).toBeLessThanOrEqual(TEXT_WIDTH(width));
      }
    }
    // The whole body survives at both widths — wrapping never drops words.
    expect(narrow.join(" ").replace(/\s+/g, " ")).toContain("needs a guard");
  });

  test("a width with no room for text still occupies exactly one row", () => {
    expect(noteCardLines("1", "anything at all", 0, "stack")).toEqual([""]);
    expect(noteCardLines("1", "anything at all", 2, "stack")).toEqual([""]);
    expect(noteCardLines("1", "anything at all", -5, "stack")).toEqual([""]);
  });

  test("always returns at least one line", () => {
    expect(noteCardLines("", "", 40, "stack")).toHaveLength(1);
  });
});

describe("noteCardLayout — split docking", () => {
  // ODD, deliberately: at an even width resolveSplitPaneWidths returns equal
  // panes, so "docks to the new side" would be indistinguishable from "docks to
  // the old one". 125 gives left 62 / right 63.
  const WIDE = NOTE_CARD_DOCK_MIN_WIDTH + 41;

  test("a split card docks to the NEW-side pane, offset by the left one", () => {
    const placed = noteCardLayout(WIDE, "split");
    const { rightWidth } = resolveSplitPaneWidths(WIDE);
    // Exactly the column split the side-by-side code uses, so the card sits
    // under the pane it is about and never straddles the other one's gutter.
    const { leftWidth } = resolveSplitPaneWidths(WIDE);
    expect(leftWidth).not.toBe(rightWidth); // the test can tell them apart
    expect(placed.cardWidth).toBe(rightWidth);
    expect(placed.cardWidth).not.toBe(leftWidth);
    expect(placed.left).toBe(WIDE - rightWidth);
    expect(placed.left + placed.cardWidth).toBe(WIDE);
  });

  test("stack spans the full width and never offsets", () => {
    const placed = noteCardLayout(WIDE, "stack");
    expect(placed.left).toBe(0);
    expect(placed.cardWidth).toBe(WIDE);
  });

  test("below the dock threshold, split falls back to full width", () => {
    // Half of a narrow pane is too little to read a comment in — hunk gates its
    // own docking on the same number.
    const narrow = NOTE_CARD_DOCK_MIN_WIDTH - 1;
    expect(noteCardLayout(narrow, "split")).toEqual(noteCardLayout(narrow, "stack"));
    expect(noteCardLayout(NOTE_CARD_DOCK_MIN_WIDTH, "split").left).toBeGreaterThan(0);
  });

  test("a docked card wraps against its PANE, not the terminal", () => {
    const body = "the boundary case is inverted here and needs a guard before it ships";
    const docked = noteCardLines("42", body, WIDE, "split");
    const spanning = noteCardLines("42", body, WIDE, "stack");
    // Narrower box, so more rows — this is why the height measurement needs the
    // layout and not just the width.
    expect(docked.length).toBeGreaterThan(spanning.length);
    for (const line of docked) {
      expect(line.length).toBeLessThanOrEqual(TEXT_WIDTH(WIDE, "split"));
    }
    expect(docked.join(" ").replace(/\s+/g, " ")).toContain("before it ships");
  });
});
