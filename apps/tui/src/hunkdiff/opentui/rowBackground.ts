// STAGE: stage-authored companion — the single row-background slot's
// precedence, pure and testable.
//
// There is exactly ONE of these slots: lineRangeBg restamps the whole row
// including the gutter (renderRows: stack rail bg + code bg), so the
// select-mode cursor range and a review mark cannot both paint. Everything
// else that decorates a row — focusLine, searchOverlay, identCursor,
// diagnostics — is a SPAN overlay on row.cell.spans and still paints on top of
// whichever background wins here, which is why a search match on a commented
// line keeps its match background.

/**
 * The row background: the select-mode cursor range wins over a review mark,
 * because losing the cursor band on a commented line would make the cursor
 * invisible exactly where the reader is about to act.
 */
export function resolveLineRangeBg(
  inCursorRange: boolean,
  cursorRangeBg: string | undefined,
  isMarked: boolean,
  markedBg: string | undefined,
): string | undefined {
  if (inCursorRange && cursorRangeBg !== undefined) {
    return cursorRangeBg;
  }
  if (isMarked && markedBg !== undefined) {
    return markedBg;
  }
  return undefined;
}
