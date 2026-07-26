// STAGE: stage-authored tests for the search preview's keyword overlay.
import { TextAttributes } from "@opentui/core";
import { describe, expect, test } from "bun:test";
import { overlayDiagnosticSpans, overlayMatchSpans } from "./matchOverlay";

const BG = "#ff8800";
const UL = TextAttributes.UNDERLINE;

describe("overlayMatchSpans", () => {
  test("splits a single span around the match, syntax color preserved", () => {
    const spans = [{ text: "const useState = 1;", fg: "#abc" }];
    expect(overlayMatchSpans(spans, "useState", BG)).toEqual([
      { text: "const ", fg: "#abc" },
      { text: "useState", fg: "#abc", bg: BG },
      { text: " = 1;", fg: "#abc" },
    ]);
  });

  test("a match spanning MULTIPLE syntax spans paints each covered piece", () => {
    // Syntax highlighting splits mid-identifier ("use"+"State" in two tokens).
    const spans = [
      { text: "import { use", fg: "#111" },
      { text: "State } from", fg: "#222" },
    ];
    expect(overlayMatchSpans(spans, "useState", BG)).toEqual([
      { text: "import { ", fg: "#111" },
      { text: "use", fg: "#111", bg: BG },
      { text: "State", fg: "#222", bg: BG },
      { text: " } from", fg: "#222" },
    ]);
  });

  test("multiple occurrences all paint; smart case mirrors the engine", () => {
    const spans = [{ text: "state STATE State", fg: "#abc" }];
    // all-lowercase query = insensitive → all three hit
    expect(overlayMatchSpans(spans, "state", BG).filter((span) => span.bg === BG)).toHaveLength(3);
    // uppercase in the query = exact → only the exact-case one
    expect(overlayMatchSpans(spans, "State", BG).filter((span) => span.bg === BG)).toEqual([
      { text: "State", fg: "#abc", bg: BG },
    ]);
  });

  test("no match and empty query pass spans through untouched", () => {
    const spans = [{ text: "nothing here", fg: "#abc" }];
    // IDENTITY, not a copy: HunkDiffBody rebuilds a row only when a cell's
    // spans changed reference, and DiffRowView's memo keys on the row object.
    // A copy here rebuilt EVERY mounted row (both cells, in split) on every
    // scroll frame while a search was live.
    expect(overlayMatchSpans(spans, "zzz", BG)).toBe(spans);
    expect(overlayMatchSpans(spans, "", BG)).toBe(spans);
  });

  test("a span's own bg loses to the match bg only inside the match", () => {
    const spans = [{ text: "x useState x", fg: "#abc", bg: "#000" }];
    expect(overlayMatchSpans(spans, "useState", BG)).toEqual([
      { text: "x ", fg: "#abc", bg: "#000" },
      { text: "useState", fg: "#abc", bg: BG },
      { text: " x", fg: "#abc", bg: "#000" },
    ]);
  });
});

describe("overlayDiagnosticSpans", () => {
  const RED = "#f00"; // error color
  const YEL = "#ff0"; // warning color

  test("two ADJACENT marks of different colors each keep their own color", () => {
    // The whole point of splitting on the RESOLVED STAMP rather than boolean
    // range membership: an error [0,5) touching a warning [5,10) shares a
    // boundary a membership walk never flips across, so a membership walk would
    // paint the whole [0,10) run in the first (error) color and the warning
    // underline would show red instead of yellow.
    const spans = [{ text: "abcdefghij", fg: "#fff" }];
    const marks = [
      { start: 0, end: 5, fg: RED },
      { start: 5, end: 10, fg: YEL },
    ];
    expect(overlayDiagnosticSpans(spans, marks)).toEqual([
      { text: "abcde", fg: RED, attributes: UL },
      { text: "fghij", fg: YEL, attributes: UL },
    ]);
  });

  test("only the marked range is underlined; surrounding text is untouched", () => {
    const spans = [{ text: "ab cd ef", fg: "#fff" }];
    expect(overlayDiagnosticSpans(spans, [{ start: 3, end: 5, fg: RED }])).toEqual([
      { text: "ab ", fg: "#fff" },
      { text: "cd", fg: RED, attributes: UL },
      { text: " ef", fg: "#fff" },
    ]);
  });

  test("overlapping marks resolve to the FIRST covering mark (error over warning)", () => {
    // The host orders errors before warnings so the first-covering-mark rule
    // gives error-over-warning at an overlap.
    const spans = [{ text: "abcdef", fg: "#fff" }];
    const marks = [
      { start: 0, end: 4, fg: RED },
      { start: 2, end: 6, fg: YEL },
    ];
    expect(overlayDiagnosticSpans(spans, marks)).toEqual([
      { text: "abcd", fg: RED, attributes: UL },
      { text: "ef", fg: YEL, attributes: UL },
    ]);
  });
});
