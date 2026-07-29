import { describe, expect, test } from "bun:test";
import { isStagingMappedRow } from "./stagingView";

/**
 * The staging cursor maps positionally onto PatchRow, so the row filter shared
 * by stagingRows and stagingRowBounds must be an ALLOW-LIST of exactly the two
 * types that mapping names. A deny-list ("everything but collapsed") would pass
 * a future `note` card straight into the mapping and desync it — the hazard
 * this predicate exists to close. Both callers share it, so testing it here
 * covers both.
 */
describe("isStagingMappedRow", () => {
  test("keeps the two types the cursor maps", () => {
    expect(isStagingMappedRow({ type: "hunk-header" })).toBe(true);
    expect(isStagingMappedRow({ type: "stack-line" })).toBe(true);
  });

  test("drops collapsed gaps, note cards, and anything unforeseen", () => {
    for (const type of ["collapsed", "note", "split-line", "some-future-row"]) {
      expect(isStagingMappedRow({ type })).toBe(false);
    }
  });
});
