import { describe, expect, test } from "bun:test";
import type { StatusEntry } from "../../core/types";
import { FILE_STATUS_FILTERS, matchesStatusFilter } from "./fileStatusFilter";

/** Porcelain v2 shorthand: "M." = staged modification, ".M" = unstaged one. */
function entry(xy: string, overrides: Partial<StatusEntry> = {}): StatusEntry {
  return {
    path: "a.ts",
    index: xy[0]!,
    worktree: xy[1]!,
    isUntracked: false,
    isUnmerged: false,
    ...overrides,
  };
}

const UNTRACKED = entry(".?", { isUntracked: true });
const CONFLICT = entry("UU", { isUnmerged: true });
// git's other conflict pairs: only ONE of the seven has "U" in the index
// column, so a letter test would call the rest staged (probed against git).
const CONFLICTS = ["UU", "AA", "DD", "AU", "UA", "DU", "UD"].map((xy) =>
  entry(xy, { isUnmerged: true }),
);

describe("matchesStatusFilter", () => {
  test("all keeps everything", () => {
    for (const item of [entry("M."), entry(".M"), UNTRACKED, CONFLICT]) {
      expect(matchesStatusFilter(item, "all")).toBe(true);
    }
  });

  test("staged is the index column", () => {
    expect(matchesStatusFilter(entry("M."), "staged")).toBe(true);
    expect(matchesStatusFilter(entry("MM"), "staged")).toBe(true);
    expect(matchesStatusFilter(entry(".M"), "staged")).toBe(false);
    expect(matchesStatusFilter(UNTRACKED, "staged")).toBe(false);
  });

  // A conflicted file is a conflict, not staged work waiting to be committed —
  // and it must not reach the filter's toggle-all, which would `git add` a file
  // still carrying markers (review-caught: AA/DD/AU/DU pass an index-letter test).
  test("NO conflict pair counts as staged, and every one counts as unstaged", () => {
    for (const conflict of CONFLICTS) {
      expect(matchesStatusFilter(conflict, "staged")).toBe(false);
      expect(matchesStatusFilter(conflict, "unstaged")).toBe(true);
    }
  });

  test("unstaged is the worktree column, and untracked counts", () => {
    expect(matchesStatusFilter(entry(".M"), "unstaged")).toBe(true);
    expect(matchesStatusFilter(entry("MM"), "unstaged")).toBe(true);
    expect(matchesStatusFilter(entry("M."), "unstaged")).toBe(false);
    expect(matchesStatusFilter(UNTRACKED, "unstaged")).toBe(true);
  });

  test("tracked and untracked partition the list", () => {
    for (const item of [entry("M."), entry(".M"), UNTRACKED, CONFLICT]) {
      expect(matchesStatusFilter(item, "tracked")).toBe(!matchesStatusFilter(item, "untracked"));
    }
    // An ADDED file is an ordinary indexed record here, so it lands in
    // tracked — the same side lazygit's `Tracked || HasStagedChanges` puts it.
    expect(matchesStatusFilter(entry("A."), "tracked")).toBe(true);
    expect(matchesStatusFilter(UNTRACKED, "untracked")).toBe(true);
  });

  test("every filter in the menu has a predicate", () => {
    for (const filter of FILE_STATUS_FILTERS) {
      expect(typeof matchesStatusFilter(entry("M."), filter)).toBe("boolean");
    }
  });
});
