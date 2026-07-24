/**
 * The identifier tokenizer + raw→rendered offset mapping. RAW offsets are the
 * UTF-16 code units the LSP spec wants; the rendered mapping must match the
 * diff row's own tab/control transform (sanitizeLine), so a tab-indented or
 * control-char line highlights the right column.
 */
import { expect, test } from "bun:test";
import { rawOffsetToRendered, tokenizeIdentifiers } from "./identifiers";

test("plain offsets: identifiers with their UTF-16 start/end", () => {
  const tokens = tokenizeIdentifiers("const total = a + b;");
  // `const` is a keyword (filtered); total, a, b survive.
  expect(tokens.map((t) => t.text)).toEqual(["total", "a", "b"]);
  const total = tokens[0]!;
  expect(total.start).toBe(6);
  expect(total.end).toBe(11);
  expect("const total = a + b;".slice(total.start, total.end)).toBe("total");
});

test("keywords are filtered from a real statement", () => {
  const tokens = tokenizeIdentifiers("return this.value === null ? x : y");
  // return/this/null filtered; value/x/y survive (=== is not an identifier).
  expect(tokens.map((t) => t.text)).toEqual(["value", "x", "y"]);
});

test("member access foo.bar.baz yields three tokens", () => {
  const tokens = tokenizeIdentifiers("foo.bar.baz()");
  expect(tokens.map((t) => t.text)).toEqual(["foo", "bar", "baz"]);
  expect(tokens.map((t) => t.start)).toEqual([0, 4, 8]);
});

test("$ and _ are identifier characters", () => {
  const tokens = tokenizeIdentifiers("const $el = _cache.get($key);");
  expect(tokens.map((t) => t.text)).toEqual(["$el", "_cache", "get", "$key"]);
});

test("tab-indented line: raw offsets stay pre-expansion, rendered offsets expand", () => {
  const raw = "\t\tconst foo = bar;";
  const tokens = tokenizeIdentifiers(raw);
  const foo = tokens.find((t) => t.text === "foo")!;
  const bar = tokens.find((t) => t.text === "bar")!;
  // RAW: two tab chars then "const " (6) → foo at 8.
  expect(foo.start).toBe(8);
  // RENDERED: each tab expands to two spaces (DIFF_CODE_TAB_WIDTH), so the two
  // tabs occupy 4 columns → foo renders at column 10.
  expect(rawOffsetToRendered(raw, foo.start)).toBe(10);
  expect(rawOffsetToRendered(raw, foo.end)).toBe(10 + "foo".length);
  // bar, further right, shifts by the same +2 the two tabs added.
  expect(rawOffsetToRendered(raw, bar.start)).toBe(bar.start + 2);
});

test("CRLF / control chars: rendered mapping drops them, raw offsets keep them", () => {
  // A trailing CR (CRLF line) plus a bell control char before an identifier.
  const raw = "let x = y;\r";
  const tokens = tokenizeIdentifiers(raw);
  const y = tokens.find((t) => t.text === "y")!;
  // The \r sits AFTER y, so y's rendered start is unchanged by the strip.
  expect(rawOffsetToRendered(raw, y.start)).toBe(y.start);

  // A control char BEFORE the identifier is stripped in the rendered text, so
  // the rendered offset is one less than the raw offset.
  const withControl = "ident";
  const idents = tokenizeIdentifiers(withControl);
  expect(idents[0]!.text).toBe("ident");
  expect(idents[0]!.start).toBe(1); // raw: after the bell
  expect(rawOffsetToRendered(withControl, idents[0]!.start)).toBe(0); // bell stripped
});

test("unicode line: astral characters count as two UTF-16 units", () => {
  // "😀" is one code point but two UTF-16 code units.
  const raw = "const emoji = '😀'; after;";
  const tokens = tokenizeIdentifiers(raw);
  const after = tokens.find((t) => t.text === "after")!;
  // Offsets are UTF-16 — slicing the raw string by them recovers the token.
  expect(raw.slice(after.start, after.end)).toBe("after");
});

test("empty and identifier-free lines yield no tokens", () => {
  expect(tokenizeIdentifiers("")).toEqual([]);
  expect(tokenizeIdentifiers("   + - * / ===")).toEqual([]);
});
