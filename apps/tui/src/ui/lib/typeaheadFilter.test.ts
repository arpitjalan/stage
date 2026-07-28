import { expect, test } from "bun:test";
import { filterTypeahead, rankTypeahead } from "./typeaheadFilter";

test("an empty query returns the corpus unchanged (same order, same items)", () => {
  const corpus = ["main", "feature/foo", "release/1.0"];
  expect(filterTypeahead(corpus, "")).toEqual(corpus);
  expect(filterTypeahead(corpus, "   ")).toEqual(corpus);
});

test("prefix matches rank above substring matches above subsequence matches", () => {
  // "feat" is a prefix of "feature/x"; a substring of "my-feature"; and a
  // subsequence of "fast-exit-alt" (f‥e‥a‥t).
  const corpus = ["my-feature", "fast-exit-alt", "feature/x"];
  expect(filterTypeahead(corpus, "feat")).toEqual(["feature/x", "my-feature", "fast-exit-alt"]);
});

test("within a tier, corpus order is preserved (stable ties)", () => {
  const corpus = ["fix-a", "fix-b", "fix-c"];
  expect(filterTypeahead(corpus, "fix")).toEqual(["fix-a", "fix-b", "fix-c"]);
});

test("matching is case-insensitive in both directions", () => {
  expect(filterTypeahead(["Feature/Login"], "feat")).toEqual(["Feature/Login"]);
  expect(filterTypeahead(["feature/login"], "FEAT")).toEqual(["feature/login"]);
});

test("a subsequence needle matches non-adjacent chars in order", () => {
  // "ffb" → feature/Foo-Bar (f‥f‥b), the fuzzy tier's reason to exist.
  expect(filterTypeahead(["feature/foo-bar", "unrelated"], "ffb")).toEqual(["feature/foo-bar"]);
});

test("order-sensitive: a subsequence must appear in query order", () => {
  // "ba" is NOT a subsequence of "abc" (b comes before a in the needle).
  expect(filterTypeahead(["abc"], "ba")).toEqual([]);
});

test("no candidate matches → empty result", () => {
  expect(filterTypeahead(["main", "develop"], "zzz")).toEqual([]);
});

test("each candidate appears once, placed by its best tier", () => {
  // "main" is a prefix of itself; it must not also surface via the substring
  // or subsequence passes.
  const result = filterTypeahead(["main"], "mai");
  expect(result).toEqual(["main"]);
  expect(result.filter((name) => name === "main")).toHaveLength(1);
});

// Multi-column rows rank as themselves, keyed by a filter text that is NOT
// everything they display — the recent-repos picker shows a branch column it
// deliberately does not match on.
const repoRows = [
  { value: "/a/stage", columns: ["stage", "main", "~/a/stage"], filterText: "stage ~/a/stage" },
  { value: "/b/repo", columns: ["repo", "main", "~/b/repo"], filterText: "repo ~/b/repo" },
  { value: "/c/repo", columns: ["repo", "topic", "~/c/repo"], filterText: "repo ~/c/repo" },
];
const rank = (query: string) => rankTypeahead(repoRows, query, (row) => row.filterText);

test("rows rank on their filterText, not on what they display", () => {
  expect(rank("stage").map((row) => row.value)).toEqual(["/a/stage"]);
});

test("a query matching only a displayed BRANCH is not a hit", () => {
  // "main" is in two rows' columns and in no row's filterText; matching it
  // would make a shared branch name select every repo — noise, not narrowing.
  expect(rank("main")).toEqual([]);
  expect(rank("topic")).toEqual([]);
});

test("two rows sharing a filterText both survive (the collision case)", () => {
  const twins = [
    { value: "/one/repo", columns: ["repo"], filterText: "repo" },
    { value: "/two/repo", columns: ["repo"], filterText: "repo" },
  ];
  expect(rankTypeahead(twins, "repo", (row) => row.filterText).map((row) => row.value)).toEqual([
    "/one/repo",
    "/two/repo",
  ]);
});
