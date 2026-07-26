// STAGE: stage-authored tests for the inline review card's line builder.
import { describe, expect, test } from "bun:test";
import { NOTE_CARD_PREFIX, noteCardLines } from "./noteCard";

const PREFIX_WIDTH = NOTE_CARD_PREFIX.length;

describe("noteCardLines", () => {
  test("joins the label and the body on one line when it fits", () => {
    expect(noteCardLines("42-43", "off-by-one", 60)).toEqual(["42-43 · off-by-one"]);
  });

  test("an empty body renders the label alone, never a dangling separator", () => {
    expect(noteCardLines("7", "", 60)).toEqual(["7"]);
    expect(noteCardLines("7", "   ", 60)).toEqual(["7"]);
  });

  test("wraps at word boundaries inside the width the prefix leaves", () => {
    const lines = noteCardLines("42-43", "the old loop covered every element here", 30);
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) {
      expect(line.length).toBeLessThanOrEqual(30 - PREFIX_WIDTH);
    }
    expect(lines.join(" ")).toBe("42-43 · the old loop covered every element here");
  });

  test("a word longer than the line hard-breaks instead of overflowing", () => {
    const needle = "x".repeat(40);
    const lines = noteCardLines("1", needle, 20);
    for (const line of lines) {
      expect(line.length).toBeLessThanOrEqual(20 - PREFIX_WIDTH);
    }
    expect(lines.join("")).toBe(`1 · ${needle}`);
  });

  test("text exactly one line wide stays one line", () => {
    const width = 30;
    const body = "b".repeat(width - PREFIX_WIDTH - "1 · ".length);
    expect(noteCardLines("1", body, width)).toEqual([`1 · ${body}`]);
    expect(noteCardLines("1", `${body}c`, width)).toHaveLength(2);
  });

  test("body newlines start new lines", () => {
    expect(noteCardLines("9", "first\nsecond", 60)).toEqual(["9 · first", "second"]);
  });

  test("a width with no room for text still occupies exactly one row", () => {
    expect(noteCardLines("1", "anything at all", 0)).toEqual([""]);
    expect(noteCardLines("1", "anything at all", PREFIX_WIDTH)).toEqual([""]);
    expect(noteCardLines("1", "anything at all", -5)).toEqual([""]);
  });

  test("always returns at least one line", () => {
    expect(noteCardLines("", "", 40)).toHaveLength(1);
  });
});
