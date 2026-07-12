import { describe, expect, test } from "bun:test";
import { parsePatch } from "../../core/patch";
import { buildPatchRows, rangeText } from "./patchLayout";

const PATCH = `diff --git a/x.ts b/x.ts
index 0000000..1111111 100644
--- a/x.ts
+++ b/x.ts
@@ -1,3 +1,4 @@
 const one = 1;
-const two = 2;
+const two: number = 2;
+
 export { one };
`;

describe("rangeText", () => {
  const rows = buildPatchRows(parsePatch(PATCH)!);
  // rows: [hunk, ctx one, del two, add two:number, add blank, ctx export]

  test("joins line text with a trailing newline, skipping hunk headers", () => {
    expect(rangeText(rows, 0, 2)).toBe("const one = 1;\nconst two = 2;\n");
  });

  test("a lone blank line is yankable, not 'nothing'", () => {
    expect(rangeText(rows, 4, 4)).toBe("\n");
  });

  test("a header-only range yields empty", () => {
    expect(rangeText(rows, 0, 0)).toBe("");
  });

  test("clamps out-of-bounds indexes", () => {
    expect(rangeText(rows, -5, 100)).toContain("export { one };");
  });
});
