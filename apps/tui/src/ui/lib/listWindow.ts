/**
 * Row windowing for the sidebar lists: staging's dual-window model (mount the
 * rows near the VIEWPORT and the rows near the CURSOR as up to two disjoint
 * slices, merged when they overlap) reduced to index arithmetic — list rows
 * are all exactly one cell tall, so the vendored binary-search geometry
 * (hunkdiff rowWindowing) degenerates to floor/ceil and needs no per-render
 * bounds array. Spacer heights are EXACT (`start − previous end`, `rowCount −
 * last end`), so total content height — and with it the scrollbox's scroll
 * range and every mounted row's absolute y — is identical to mounting the
 * whole list; mouse hit geometry cannot drift.
 *
 * The cursor slice exists for the same reason as staging's: a G-jump must
 * paint its destination in the very render that moves the cursor — the
 * viewport mirror only catches up a frame later. The slices must stay
 * SEPARATE windows: spanning viewport-to-cursor would mount everything
 * between them, which on a 10k-row explorer is the exact cost windowing
 * removes.
 */

export interface ListWindowSegment {
  /** First mounted row (absolute index). */
  start: number;
  /** One past the last mounted row (absolute index). */
  end: number;
  /** Spacer height between the previous segment's end (or the top) and `start`. */
  gapBefore: number;
}

export interface ListWindows {
  segments: ListWindowSegment[];
  /** Spacer height below the last segment (`rowCount − last end`). */
  trailingGap: number;
}

export function resolveListWindows(options: {
  rowCount: number;
  /** The scrollbox scrollTop mirror — may lag a frame (the cursor slice covers). */
  viewportTop: number;
  viewportHeight: number;
  /** Selected row: always mounted, even when the viewport mirror is stale. */
  cursor: number;
  overscan: number;
}): ListWindows {
  const { rowCount, viewportTop, viewportHeight, cursor, overscan } = options;
  if (rowCount === 0) {
    return { segments: [], trailingGap: 0 };
  }
  const clamp = (index: number) => Math.max(0, Math.min(rowCount, index));
  const intervals = [
    {
      start: clamp(Math.floor(viewportTop) - overscan),
      end: clamp(Math.ceil(viewportTop + Math.max(0, viewportHeight)) + overscan),
    },
    { start: clamp(cursor - overscan), end: clamp(cursor + 1 + overscan) },
  ].sort((a, b) => a.start - b.start);
  // Overlapping OR adjacent slices are one slice — a zero-height spacer
  // between them would still split React's children for nothing.
  const merged =
    intervals[0]!.end >= intervals[1]!.start
      ? [{ start: intervals[0]!.start, end: Math.max(intervals[0]!.end, intervals[1]!.end) }]
      : intervals;
  const segments: ListWindowSegment[] = [];
  let previousEnd = 0;
  for (const interval of merged) {
    // Clamping can empty an interval (a cursor parked past the end while the
    // list shrinks mid-refresh); an empty segment renders nothing.
    if (interval.end <= interval.start) {
      continue;
    }
    segments.push({
      start: interval.start,
      end: interval.end,
      gapBefore: interval.start - previousEnd,
    });
    previousEnd = interval.end;
  }
  return { segments, trailingGap: rowCount - previousEnd };
}
