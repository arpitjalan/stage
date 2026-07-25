import { describe, expect, test } from "bun:test";
import { hoverLines } from "./hoverText";

describe("hoverLines", () => {
  test("MarkupContent: the fenced signature survives, its delimiters do not", () => {
    // The real typescript-language-server payload (probe-verified shape).
    const contents = {
      kind: "markdown",
      value: "\n```typescript\nfunction greet(name: string): string\n```\n",
    };
    expect(hoverLines(contents)).toEqual(["function greet(name: string): string"]);
  });

  test("a bare MarkedString normalizes like MarkupContent", () => {
    expect(hoverLines("const x: number")).toEqual(["const x: number"]);
  });

  test("the legacy { language, value } MarkedString uses its value", () => {
    expect(hoverLines({ language: "typescript", value: "let y: string" })).toEqual([
      "let y: string",
    ]);
  });

  test("an ARRAY of mixed shapes concatenates in order", () => {
    expect(
      hoverLines([{ language: "typescript", value: "function f(): void" }, "Does a thing."]),
    ).toEqual(["function f(): void", "Does a thing."]);
  });

  test("blank-line runs collapse to one, and leading/trailing blanks are dropped", () => {
    expect(hoverLines("\n\n\nfirst\n\n\n\nsecond\n\n")).toEqual(["first", "", "second"]);
  });

  test("heading marks and backslash line-break escapes are stripped", () => {
    expect(hoverLines("## Summary\nline one\\\nname\\_with\\_underscores")).toEqual([
      "Summary",
      "line one",
      "name_with_underscores",
    ]);
  });

  test("empty, null, and empty-array payloads produce no lines", () => {
    expect(hoverLines(null)).toEqual([]);
    expect(hoverLines(undefined)).toEqual([]);
    expect(hoverLines("")).toEqual([]);
    expect(hoverLines([])).toEqual([]);
    expect(hoverLines({ kind: "markdown", value: "\n```\n```\n" })).toEqual([]);
  });
});
