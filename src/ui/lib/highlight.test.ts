import { describe, expect, test } from "bun:test";
import { buildPatchRows } from "../components/PatchEditor";
import { parsePatch } from "../../core/patch";
import { fitTokens, tokenizePatchRows, wrapTokens } from "./highlight";

const PATCH = `diff --git a/x.ts b/x.ts
index 0000000..1111111 100644
--- a/x.ts
+++ b/x.ts
@@ -1,3 +1,4 @@
 const one = 1;
-const two = 2;
+const two: number = 2;
+const three = "three";
 export { one };
`;

const patchRows = () => buildPatchRows(parsePatch(PATCH)!);

describe("tokenizePatchRows", () => {
  test("colors real typescript rows, one token line per row", async () => {
    const rows = patchRows();
    const tokens = await tokenizePatchRows(rows, "typescript", "github-dark-default");
    expect(tokens).not.toBeNull();
    expect(tokens!).toHaveLength(rows.length);
    // Hunk-header rows carry no tokens (sparse); line rows round-trip their text.
    rows.forEach((row, index) => {
      const line = tokens![index];
      if (row.type === "hunk") {
        expect(line).toBeUndefined();
      } else {
        expect(line!.map((token) => token.content).join("")).toBe(row.text);
      }
    });
    // Syntax coloring actually happened: a keyword differs from plain text.
    const constRow = tokens![rows.findIndex((row) => row.type === "line")]!;
    const colors = new Set(constRow.map((token) => token.color));
    expect(colors.size).toBeGreaterThan(1);
  });

  test("aborting between hunks returns null (plain render)", async () => {
    const rows = patchRows();
    const tokens = await tokenizePatchRows(rows, "typescript", "github-dark-default", () => true);
    expect(tokens).toBeNull();
  });

  test("no language / unknown language falls back to plain (null)", async () => {
    const rows = patchRows();
    expect(await tokenizePatchRows(rows, undefined, "github-dark-default")).toBeNull();
    expect(await tokenizePatchRows(rows, "not-a-language", "github-dark-default")).toBeNull();
  });
});

describe("fitTokens", () => {
  const tokens = [
    { content: "const ", color: "#f00" },
    { content: "value", color: "#0f0" },
    { content: " = 1;", color: "#00f" },
  ];

  test("passes everything through when it fits", () => {
    expect(fitTokens(tokens, 80)).toEqual(tokens);
  });

  test("clips the boundary token (with fitText's truncation marker) and drops the rest", () => {
    const clipped = fitTokens(tokens, 8);
    expect(clipped.map((token) => token.content).join("")).toBe("const v.");
    expect(clipped).toHaveLength(2);
    expect(clipped[1]!.color).toBe("#0f0");
  });

  test("the marker survives a clip landing exactly on a token boundary", () => {
    // "const value" is 11 cells and ends exactly at a token edge; more content
    // follows, so the render must still show the truncation marker.
    const clipped = fitTokens(tokens, 11);
    expect(clipped.map((token) => token.content).join("")).toBe("const valu.");
  });

  test("wide glyphs count as two cells", () => {
    const wide = [{ content: "日本語ラベル" }];
    expect(
      fitTokens(wide, 4)
        .map((token) => token.content)
        .join(""),
    ).toBe("日.");
  });
});

describe("wrapTokens", () => {
  test("splits across lines preserving each fragment's color", () => {
    const tokens = [
      { content: "const ", color: "#f00" },
      { content: "verylongidentifier", color: "#0f0" },
    ];
    const lines = wrapTokens(tokens, 10);
    expect(lines.map((line) => line.map((token) => token.content).join(""))).toEqual([
      "const very",
      "longidenti",
      "fier",
    ]);
    expect(lines[0]![1]!.color).toBe("#0f0");
    expect(lines[1]![0]!.color).toBe("#0f0");
  });

  test("returns the original array when nothing wraps", () => {
    const tokens = [{ content: "short" }];
    expect(wrapTokens(tokens, 40)[0]).toBe(tokens);
  });
});
