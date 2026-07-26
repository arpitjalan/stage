// STAGE: stage-authored companion — keyword highlighting for the search
// preview's focus line (VS Code's model: the MATCH is painted, not the row),
// plus the code-nav cursor and LSP diagnostic overlays that reuse its splitter.
import { TextAttributes } from "@opentui/core";
import type { RenderSpan } from "../ui/diff/pierre";

/** One rendered-text range to underline, already mapped out of raw LSP offsets. */
export interface DiagnosticMark {
  start: number;
  end: number;
  fg: string;
}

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
 *
 * STAGE: a no-op returns the INPUT ARRAY, never a copy. The caller rebuilds a
 * row only when a cell's spans changed identity, and DiffRowView's memo keys on
 * the row object — a fresh copy per zero-match cell rebuilt every mounted row
 * (twice per row in split) on every scroll frame while a search was live.
 */
export function overlayMatchSpans(spans: RenderSpan[], query: string, bg: string): RenderSpan[] {
  if (query === "") {
    return spans;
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
    return spans;
  }

  return restampRanges(spans, rangeStamper(matches, { bg }));
}

// STAGE: sibling of overlayMatchSpans for the code-nav cursor — repaint ONE
// explicit [start, end) rendered-text range's bg (the identifier under the
// cursor), splitting spans at the boundaries and preserving each piece's fg.
// The offsets are already in rendered-text space (the caller mapped raw→
// rendered through the same tab/control transform the rows paint), so no
// occurrence search is needed here.
export function overlayOffsetSpan(
  spans: RenderSpan[],
  start: number,
  end: number,
  bg: string,
): RenderSpan[] {
  if (end <= start) {
    return spans; // identity on the no-op branch — see overlayMatchSpans
  }
  return restampRanges(spans, rangeStamper([[start, end]], { bg }));
}

// STAGE: LSP diagnostics — underline each mark's rendered-text range in the
// severity color, LEAVING bg alone (bg belongs to the cursor/search overlays,
// and a bg-tinted error would fight the identCursor). Marks may overlap and
// may carry different colors; the FIRST covering mark wins, so the host orders
// errors before warnings to get error-over-warning resolution.
export function overlayDiagnosticSpans(
  spans: RenderSpan[],
  marks: readonly DiagnosticMark[],
): RenderSpan[] {
  const usable = marks.filter((mark) => mark.end > mark.start);
  if (usable.length === 0) {
    return spans; // identity on the no-op branch — see overlayMatchSpans
  }
  return restampRanges(spans, (index) => {
    const hit = usable.find((mark) => index >= mark.start && index < mark.end);
    return hit ? { fg: hit.fg, attributes: TextAttributes.UNDERLINE } : null;
  });
}

/** What one rendered-text index is restamped with (null = leave it alone). */
interface SpanStamp {
  fg?: string;
  bg?: string;
  /** OR-ed onto the piece's existing attributes, never replacing them. */
  attributes?: number;
}

/** A resolver that answers with one constant stamp inside any of `ranges`. */
function rangeStamper(
  ranges: readonly [number, number][],
  stamp: SpanStamp,
): (index: number) => SpanStamp | null {
  return (index) => (ranges.some(([start, end]) => index >= start && index < end) ? stamp : null);
}

function sameStamp(a: SpanStamp | null, b: SpanStamp | null): boolean {
  if (a === b) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  return a.fg === b.fg && a.bg === b.bg && a.attributes === b.attributes;
}

function applyStamp(span: RenderSpan, text: string, stamp: SpanStamp | null): RenderSpan {
  if (!stamp) {
    return { ...span, text };
  }
  const next: RenderSpan = { ...span, text };
  if (stamp.fg !== undefined) {
    next.fg = stamp.fg;
  }
  if (stamp.bg !== undefined) {
    next.bg = stamp.bg;
  }
  if (stamp.attributes !== undefined) {
    next.attributes = (span.attributes ?? 0) | stamp.attributes;
  }
  return next;
}

// STAGE: shared span splitter — walk the row's rendered-text indexes asking
// `stampAt` what each one should carry, and cut a new piece wherever the
// RESOLVED STAMP changes. Splitting on the stamp (not on boolean membership)
// is what lets two ADJACENT diagnostics of different severity keep their own
// colors: a membership walk never flips at their shared boundary, so the whole
// run would take the first color.
function restampRanges(
  spans: readonly RenderSpan[],
  stampAt: (index: number) => SpanStamp | null,
): RenderSpan[] {
  const result: RenderSpan[] = [];
  let offset = 0;
  for (const span of spans) {
    let sliceStart = 0;
    let sliceStamp = stampAt(offset);
    for (let index = 1; index <= span.text.length; index += 1) {
      const nextStamp = index === span.text.length ? null : stampAt(offset + index);
      if (index === span.text.length || !sameStamp(nextStamp, sliceStamp)) {
        const piece = span.text.slice(sliceStart, index);
        if (piece !== "") {
          result.push(applyStamp(span, piece, sliceStamp));
        }
        sliceStart = index;
        sliceStamp = nextStamp;
      }
    }
    offset += span.text.length;
  }
  return result;
}
