import { expect, test } from "bun:test";
import { filterTypeahead } from "./typeaheadFilter";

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
