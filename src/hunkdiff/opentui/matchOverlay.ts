// STAGE: stage-authored companion — keyword highlighting for the search
// preview's focus line (VS Code's model: the MATCH is painted, not the row).
import type { RenderSpan } from "../ui/diff/pierre";

/**
 * Repaint every occurrence of `query` across a row's highlighted spans with
 * `bg`, splitting spans at match boundaries so syntax colors survive.
 *
 * The occurrences are found HERE, in the row's own (tab-expanded) text,
 * rather than mapped from the engine's byte ranges: the renderer's text and
 * the engine's line diverge (tab expansion, long-line truncation), and a
 * plain-mode grep match is a literal substring — recomputable exactly.
 * Smart case mirrors the engine: an all-lowercase query matches
 * case-insensitively, any uppercase makes it exact.
 */
export function overlayMatchSpans(
  spans: readonly RenderSpan[],
  query: string,
  bg: string,
): RenderSpan[] {
  if (query === "") {
    return [...spans];
  }
  const text = spans.map((span) => span.text).join("");
  const caseSensitive = query !== query.toLowerCase();
  const haystack = caseSensitive ? text : text.toLowerCase();
  const needle = caseSensitive ? query : query.toLowerCase();
  const matches: [number, number][] = [];
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) {
      break;
    }
    matches.push([at, at + needle.length]);
    from = at + needle.length;
  }
  if (matches.length === 0) {
    return [...spans];
  }

  return restampRanges(spans, matches, bg);
}

// STAGE: sibling of overlayMatchSpans for the code-nav cursor — repaint ONE
// explicit [start, end) rendered-text range's bg (the identifier under the
// cursor), splitting spans at the boundaries and preserving each piece's fg.
// The offsets are already in rendered-text space (the caller mapped raw→
// rendered through the same tab/control transform the rows paint), so no
// occurrence search is needed here.
export function overlayOffsetSpan(
  spans: readonly RenderSpan[],
  start: number,
  end: number,
  bg: string,
): RenderSpan[] {
  if (end <= start) {
    return [...spans];
  }
  return restampRanges(spans, [[start, end]], bg);
}

// STAGE: shared span splitter — restamp `bg` on every rendered-text index
// inside any of `ranges`, splitting spans wherever membership flips and
// keeping fg. Both overlay entry points delegate here (the split logic was
// duplicated between the query and offset variants).
function restampRanges(
  spans: readonly RenderSpan[],
  ranges: readonly [number, number][],
  bg: string,
): RenderSpan[] {
  const inRange = (index: number) => ranges.some(([start, end]) => index >= start && index < end);
  const result: RenderSpan[] = [];
  let offset = 0;
  for (const span of spans) {
    // Split this span wherever range-membership flips.
    let sliceStart = 0;
    let sliceInRange = inRange(offset);
    for (let index = 1; index <= span.text.length; index += 1) {
      const flips = index === span.text.length || inRange(offset + index) !== sliceInRange;
      if (flips) {
        const piece = span.text.slice(sliceStart, index);
        if (piece !== "") {
          result.push(sliceInRange ? { ...span, text: piece, bg } : { ...span, text: piece });
        }
        sliceStart = index;
        sliceInRange = !sliceInRange;
      }
    }
    offset += span.text.length;
  }
  return result;
}
