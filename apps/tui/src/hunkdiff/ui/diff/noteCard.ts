// STAGE: stage-authored companion — the inline review card's rendered lines.
//
// THE single source of a note row's height: measureRenderedRowHeight returns
// `.length` and renderRow maps the SAME array 1:1. A card that measured 1 and
// rendered N would misplace every row below it (cursor, clicks and yanks all
// land wrong), so neither side may compute lines of its own.
//
// The prose wrap is reimplemented here rather than imported from src/lib/text:
// the dependency direction is src/lib → src/hunkdiff, never the reverse.
import { sanitizeTerminalLine } from "../../lib/terminalText";
import { measureTextWidth, sliceTextByWidth } from "../lib/text";

/**
 * The card's gutter rail, prepended to every rendered line. A FIXED indent,
 * not one derived from the line-number gutter: noteCardLines takes primitives
 * only, so measure and render need no shared gutter state to agree on height.
 */
export const NOTE_CARD_PREFIX = "     ▎ ";

/** Cells the rail prefix occupies — the renderer pads the text against it. */
export const NOTE_CARD_PREFIX_WIDTH = measureTextWidth(NOTE_CARD_PREFIX);

/** Wrap one paragraph at `width` cells, breaking on spaces where one fits. */
function wrapProse(text: string, width: number): string[] {
  const safe = sanitizeTerminalLine(text).replaceAll("\t", "  ");
  if (measureTextWidth(safe) <= width) {
    return [safe];
  }

  const lines: string[] = [];
  let rest = safe;
  while (measureTextWidth(rest) > width) {
    // Offset 0 keeps the slice a literal prefix, so the UTF-16 advance below
    // stays exact.
    let head = sliceTextByWidth(rest, 0, width).text;
    if (head.length === 0) {
      break; // width narrower than one cluster; emit the rest oversized
    }
    const lastSpace = head.lastIndexOf(" ");
    // Only break at a space past the line's cell midpoint — a pathological
    // token (a URL, a long identifier) falls back to a hard break.
    if (lastSpace > 0 && measureTextWidth(head.slice(0, lastSpace)) > width / 2) {
      head = head.slice(0, lastSpace);
    }
    lines.push(head);
    rest = rest.slice(head.length).replace(/^ +/, "");
  }
  lines.push(rest);
  return lines;
}

/**
 * The card's rendered lines, WITHOUT the rail prefix (the renderer adds it, so
 * the rail can carry its own color). `width` is the full row width; the prefix
 * is reserved here so both callers pass the same number.
 *
 * A card is prose, not code: it wraps even when the view has wrapping off —
 * clipping it would hide the comment. Always at least one line.
 */
export function noteCardLines(label: string, body: string, width: number): string[] {
  const textWidth = width - NOTE_CARD_PREFIX_WIDTH;
  if (textWidth <= 0) {
    // No room for text; the card still occupies exactly one row so measure and
    // render agree (the estimate* geometry helpers measure at width 0).
    return [""];
  }
  const text = body.trim() === "" ? label : `${label} · ${body}`;
  return text.split("\n").flatMap((paragraph) => wrapProse(paragraph, textWidth));
}
