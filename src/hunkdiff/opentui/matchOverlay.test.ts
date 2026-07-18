// STAGE: stage-authored tests for the search preview's keyword overlay.
import { describe, expect, test } from "bun:test";
import { overlayMatchSpans } from "./matchOverlay";

const BG = "#ff8800";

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
    expect(overlayMatchSpans(spans, "zzz", BG)).toEqual(spans);
    expect(overlayMatchSpans(spans, "", BG)).toEqual(spans);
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
