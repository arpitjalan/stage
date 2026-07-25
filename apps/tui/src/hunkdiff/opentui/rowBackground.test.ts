// STAGE: stage-authored tests for the single row-background slot's precedence.
import { expect, test } from "bun:test";
import { resolveLineRangeBg } from "./rowBackground";

test("a marked line paints the mark background", () => {
  expect(resolveLineRangeBg(false, "#cursor", true, "#mark")).toBe("#mark");
});

test("a cursor-range line paints the cursor background", () => {
  expect(resolveLineRangeBg(true, "#cursor", false, "#mark")).toBe("#cursor");
});

test("a marked line UNDER the cursor keeps the cursor band", () => {
  expect(resolveLineRangeBg(true, "#cursor", true, "#mark")).toBe("#cursor");
});

test("an unmarked line outside the cursor range has no background", () => {
  expect(resolveLineRangeBg(false, "#cursor", false, "#mark")).toBeUndefined();
});

test("a flag without its color falls through to the next tier", () => {
  expect(resolveLineRangeBg(true, undefined, true, "#mark")).toBe("#mark");
  expect(resolveLineRangeBg(false, "#cursor", true, undefined)).toBeUndefined();
});
