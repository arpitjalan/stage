import { describe, expect, test } from "bun:test";
import { fitText, measureTextWidth, padText, sanitizeLine, wrapText } from "./text";

describe("sanitizeLine", () => {
  test("strips C0 and C1 control bytes that could corrupt the terminal grid", () => {
    expect(sanitizeLine("ab")).toBe("ab"); // BEL
    expect(sanitizeLine("ab")).toBe("ab"); // ESC
    expect(sanitizeLine("ab")).toBe("ab"); // CSI (C1) — the review fix
    expect(sanitizeLine("ab")).toBe("ab"); // NEL (C1)
  });

  test("expands tabs and keeps printable unicode", () => {
    expect(sanitizeLine("a\tb")).toBe("a  b");
    expect(sanitizeLine("café — 日本")).toBe("café — 日本");
  });
});

describe("cell-width math", () => {
  test("CJK counts as two cells", () => {
    expect(measureTextWidth("日本")).toBe(4);
    expect(measureTextWidth("ab日")).toBe(4);
  });

  test("fitText truncates with a dot without splitting a wide char", () => {
    expect(fitText("hello world", 5)).toBe("hell.");
    expect(fitText("hello", 10)).toBe("hello");
    const fitted = fitText("日本語テスト", 5);
    expect(measureTextWidth(fitted)).toBeLessThanOrEqual(5);
    expect(fitted.endsWith(".")).toBe(true);
  });

  test("padText yields exactly the requested width", () => {
    expect(padText("ab", 5)).toBe("ab   ");
    expect(measureTextWidth(padText("日本", 7))).toBe(7);
  });
});

describe("wrapText", () => {
  test("hard-breaks code lines at the exact cell width", () => {
    expect(wrapText("abcdefghij", 4)).toEqual(["abcd", "efgh", "ij"]);
    expect(wrapText("short", 10)).toEqual(["short"]);
  });

  test("word mode breaks at spaces and swallows the break space", () => {
    expect(wrapText("the quick brown fox", 10, { words: true })).toEqual([
      "the quick",
      "brown fox",
    ]);
  });

  test("word mode hard-breaks pathological tokens (no space past midpoint)", () => {
    expect(wrapText("https://example.com/very/long", 10, { words: true })[0]!.length).toBe(10);
  });

  test("wide glyphs never split across lines", () => {
    expect(wrapText("日本語です", 5)).toEqual(["日本", "語で", "す"]);
  });
});
