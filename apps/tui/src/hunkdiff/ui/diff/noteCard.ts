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

/** The rail with the indent dropped, for panes too narrow to spare it. */
export const NOTE_CARD_PREFIX_NARROW = "▎ ";

/** Below this pane width the full indent costs more than it communicates. */
export const NOTE_CARD_NARROW_WIDTH = 40;

/** Where a card sits and how much room its text gets. */
export interface NoteCardLayout {
  /** Blank cells before the card — nonzero only when docked. */
  left: number;
  /** Cells the card itself occupies. */
  cardWidth: number;
  /** The rail, painted at the start of every one of the card's lines. */
  prefix: string;
  /** Cells left for text after the rail. */
  textWidth: number;
}

/**
 * THE single source for a card's placement, like noteCardLines is for its
 * lines: the measurer wraps against the textWidth this returns and the
 * renderer paints this exact prefix at this exact offset, so neither a
 * width-dependent rail nor split docking can desync the two.
 *
 * SPLIT docks the card under the new side, mirroring hunk: our comments are
 * new-side only (see insertNoteRows), so a card always belongs to the right
 * pane and never straddles the gutter of code it is not about.
 *
 * Deliberately NOT hunk's `clamp(preferred, 28, …)` minimum card width. Their
 * card is a positioned box that owns its columns; ours is inline rows padded
 * into a full-width box, so a line wider than its space is CLIPPED — and
 * clipping a review comment loses the reviewer's words. Narrowing the rail
 * buys the same readability with nothing lost.
 */
// `layout` is unused now that a card always spans the width, but stays in the
// signature: it is on the ROW, every caller threads it, and a future card that
// docks again would need it back at both the measure and the render site.
export function noteCardLayout(width: number, _layout: "split" | "stack"): NoteCardLayout {
  // STAGE: a card spans the FULL width in both layouts. It used to dock under
  // the new-side pane in split, which cost it half the terminal: one sentence
  // stacked six rows deep while the old-side column beside it sat empty — a
  // card's rows are new-side, so the old column has nothing to draw at exactly
  // the rows the card occupies. Docking bought a tidier left edge and paid for
  // it in height on the widest screens. The commented rows now carry the note
  // colour on their rail (see insertNoteRows), which is what actually says
  // which side the comment is about.
  const cardWidth = Math.max(0, width);
  const prefix = cardWidth < NOTE_CARD_NARROW_WIDTH ? NOTE_CARD_PREFIX_NARROW : NOTE_CARD_PREFIX;
  return {
    left: 0,
    cardWidth,
    prefix,
    textWidth: cardWidth - measureTextWidth(prefix),
  };
}

/** Rows a draft card spends beyond its text: the save/cancel footer. */
export const NOTE_CARD_DRAFT_CHROME = 1;

/**
 * Textarea rows a draft body needs at this width — THE single source of a
 * DRAFT card's height, exactly as noteCardLines is for a saved one. The
 * measurer returns this plus NOTE_CARD_DRAFT_CHROME and the renderer sizes the
 * textarea to precisely this, so a composer cannot measure one height and paint
 * another while it grows under the typist.
 *
 * Counts SOFT wraps, not just newlines: a long paragraph occupies as many rows
 * as the textarea will actually use.
 */
export function noteCardDraftRows(body: string, width: number, layout: "split" | "stack"): number {
  const { textWidth } = noteCardLayout(width, layout);
  if (textWidth <= 0) {
    return 1;
  }
  return body
    .split("\n")
    .reduce((total, line) => total + Math.max(1, Math.ceil(measureTextWidth(line) / textWidth)), 0);
}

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
export function noteCardLines(
  label: string,
  body: string,
  width: number,
  layout: "split" | "stack",
): string[] {
  const { textWidth } = noteCardLayout(width, layout);
  if (textWidth <= 0) {
    // No room for text; the card still occupies exactly one row so measure and
    // render agree (the estimate* geometry helpers measure at width 0).
    return [""];
  }
  const text = body.trim() === "" ? label : `${label} · ${body}`;
  return text.split("\n").flatMap((paragraph) => wrapProse(paragraph, textWidth));
}
