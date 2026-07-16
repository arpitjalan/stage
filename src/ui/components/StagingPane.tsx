import type { ScrollBoxRenderable } from "@opentui/core";
import { useMemo, type RefObject } from "react";
import {
  DiffRowView,
  useHighlightedDiff,
  type AppTheme,
  type HunkDiffFile,
} from "../../hunkdiff/opentui";
import { fileWithinHighlightBudget } from "../../hunkdiff/ui/diff/useHighlightedDiff";
import { resolveVisiblePlannedRowWindow } from "../../hunkdiff/ui/diff/rowWindowing";
import { useScrollViewport } from "../lib/scrollViewport";
import { clampIndex } from "../../lib/list";
import { padText } from "../../lib/text";
import { useScrollRowIntoView } from "../lib/scroll";
import {
  stagingInternalFile,
  stagingLineNumberDigits,
  stagingRowBounds,
  stagingRows,
  stagingViewWidth,
} from "../lib/stagingView";
import { PaneShell } from "./PaneShell";
import type { StageTheme } from "../theme";

/** Rows kept mounted beyond the staging viewport (cursor jumps land ready). */
const STAGING_OVERSCAN_ROWS = 40;

/** Right-pane chrome for staging mode: title row + scrollbox hosting the editor. */
export function StagingPane({
  cursor,
  anchor,
  path,
  file,
  rowCount,
  wrap,
  scrollRef,
  side,
  theme,
  diffTheme,
  width,
  title,
  badge,
  includedRows,
}: {
  cursor: number;
  anchor: number | null;
  path: string;
  /** The staged/unstaged patch in hunkdiff's public file model. */
  file: HunkDiffFile;
  /** The controller's PatchRow count — the renderer's rows must match it 1:1. */
  rowCount: number;
  /** Wrap long code lines onto continuation rows instead of clipping. */
  wrap: boolean;
  scrollRef: RefObject<ScrollBoxRenderable | null>;
  side: "unstaged" | "staged";
  theme: StageTheme;
  diffTheme: AppTheme;
  width: number;
  /** Title override (the patch builder reuses this pane over a COMMIT's diff). */
  title?: string;
  /** Corner badge override; defaults to the side's label/color. */
  badge?: { label: string; color: string };
  /** Rows already IN the custom patch — painted with a persistent tint. */
  includedRows?: ReadonlySet<number>;
}) {
  const sideLabel = badge?.label ?? (side === "unstaged" ? "UNSTAGED" : "STAGED");
  const sideColor = badge?.color ?? (side === "unstaged" ? theme.modified : theme.added);
  const titleWidth = Math.max(1, width - 2 - sideLabel.length - 3);

  return (
    <PaneShell
      borderColor={theme.accent}
      theme={theme}
      scrollRef={scrollRef}
      header={
        <>
          <text fg={theme.text}>{padText(title ?? `Staging: ${path}`, titleWidth)}</text>
          <text fg={sideColor}>{`  ${sideLabel} `}</text>
        </>
      }
    >
      <StagingView
        cursor={cursor}
        anchor={anchor}
        file={file}
        rowCount={rowCount}
        wrap={wrap}
        scrollRef={scrollRef}
        theme={theme}
        diffTheme={diffTheme}
        width={stagingViewWidth(width)}
        includedRows={includedRows}
      />
    </PaneShell>
  );
}

/**
 * The line-addressable staging view, rendered through the vendored diff
 * renderer's stack rows (stagingRows keeps them 1:1 with the controller's
 * PatchRow indexes). hunkdiff's read-only stream stays for browsing; this view
 * exists so a cursor can pick hunks and lines to operate on.
 */
function StagingView({
  cursor,
  anchor,
  file,
  rowCount,
  wrap,
  scrollRef,
  theme,
  diffTheme,
  width,
  includedRows,
}: {
  cursor: number;
  anchor: number | null;
  file: HunkDiffFile;
  rowCount: number;
  wrap: boolean;
  scrollRef: RefObject<ScrollBoxRenderable | null>;
  theme: StageTheme;
  diffTheme: AppTheme;
  width: number;
  includedRows?: ReadonlySet<number>;
}) {
  const internal = stagingInternalFile(file);
  const highlight = useHighlightedDiff({
    file: internal,
    theme: diffTheme,
    // Same whole-file budget as the read views: HAST for a giant file costs
    // memory and event-loop time regardless of what mounts.
    shouldLoadHighlight: fileWithinHighlightBudget(internal),
  });
  // Invariant for a given patch: rows only change when the file or the async
  // highlight lands, never on cursor moves — DiffRowView's memo depends on it.
  const rows = useMemo(() => stagingRows(file, highlight, diffTheme), [file, highlight, diffTheme]);
  const lineNumberDigits = stagingLineNumberDigits(file);

  // Wrapped rows are taller than one cell, so cursor scrolling needs each row's
  // visual offset instead of its index. stagingRowBounds throws on a row-count
  // mismatch (the boundary catches it — see App's PaneErrorBoundary).
  const bounds = useMemo(
    () => stagingRowBounds(file, diffTheme, width, wrap, rowCount),
    [file, diffTheme, width, wrap, rowCount],
  );

  // Keep the cursor row visible, mirroring the sidebar list behavior. The
  // cursor is clamped for the transient render where rows shrank first.
  const safeCursor = clampIndex(cursor, rowCount);
  const cursorBounds = bounds[safeCursor];
  useScrollRowIntoView(scrollRef, cursorBounds?.top ?? 0, { height: cursorBounds?.height ?? 1 });

  const rangeStart = anchor === null ? cursor : Math.min(anchor, cursor);
  const rangeEnd = anchor === null ? cursor : Math.max(anchor, cursor);

  // Row windowing: mount the rows near the VIEWPORT and the rows near the
  // CURSOR as (up to) two disjoint slices. The cursor slice means a G-jump
  // shows its destination in the same render that moves the cursor — the
  // viewport state only catches up a frame later. They must stay SEPARATE
  // windows: spanning viewport-to-cursor would mount everything between
  // them, which on a 40k-row file is the exact crash windowing prevents.
  // Before the first real viewport read, assume a generous height instead
  // of mounting a possibly-giant file whole.
  const scrollViewport = useScrollViewport(scrollRef, file.id);
  const viewportHeight = scrollViewport.height > 0 ? scrollViewport.height : 200;
  const lastBound = bounds[bounds.length - 1];
  const bodyHeight = lastBound ? lastBound.top + lastBound.height : 0;
  const cursorTop = cursorBounds?.top ?? 0;
  const intervals: Array<{ top: number; height: number }> = [
    {
      top: scrollViewport.top - STAGING_OVERSCAN_ROWS,
      height: viewportHeight + 2 * STAGING_OVERSCAN_ROWS,
    },
    {
      top: cursorTop - STAGING_OVERSCAN_ROWS,
      height: (cursorBounds?.height ?? 1) + 2 * STAGING_OVERSCAN_ROWS,
    },
  ].sort((a, b) => a.top - b.top);
  const mergedIntervals =
    intervals[0]!.top + intervals[0]!.height >= intervals[1]!.top
      ? [
          {
            top: intervals[0]!.top,
            height:
              Math.max(
                intervals[0]!.top + intervals[0]!.height,
                intervals[1]!.top + intervals[1]!.height,
              ) - intervals[0]!.top,
          },
        ]
      : intervals;
  const windows = mergedIntervals
    .map((interval) =>
      resolveVisiblePlannedRowWindow({
        plannedRows: rows,
        sectionGeometry: { rowBounds: bounds, bodyHeight },
        visibleBodyBounds: interval,
      }),
    )
    .filter((slice) => slice.plannedRows.length > 0);

  // A renderer row stream of a different length would put the cursor on the
  // wrong lines; refuse to render (the boundary shows a contained fallback).
  // AFTER every hook: a conditional throw above a hook breaks the Rules of
  // Hooks on the exact transient render this guard exists to catch.
  if (rows.length !== rowCount) {
    throw new Error(
      `staging renderer rows out of sync for ${file.path ?? file.id}: rendered ${rows.length}, patch editor expects ${rowCount}`,
    );
  }

  // Stitch the slices with exact spacers: [top gap][slice][middle gap][slice]
  // [bottom gap]; every gap height comes from the same bounds the scrollbox
  // scrolls against, so total content height is unchanged.
  const sliceEnd = (slice: (typeof windows)[number]) => {
    const last = bounds[slice.startIndex + slice.plannedRows.length - 1];
    return last ? last.top + last.height : 0;
  };
  let previousEnd = 0;
  const segments = windows.map((slice) => {
    const sliceTop = bounds[slice.startIndex]?.top ?? 0;
    const gapBefore = Math.max(0, sliceTop - previousEnd);
    previousEnd = sliceEnd(slice);
    return { slice, gapBefore };
  });
  const trailingGap = Math.max(0, bodyHeight - previousEnd);

  return (
    <box style={{ width: "100%", flexDirection: "column" }}>
      {segments.map(({ slice, gapBefore }) => (
        <box key={`window:${slice.startIndex}`} style={{ width: "100%", flexDirection: "column" }}>
          {gapBefore > 0 ? <box style={{ width: "100%", height: gapBefore }} /> : null}
          {slice.plannedRows.map((row, offset) => {
            const index = slice.startIndex + offset;
            return (
              <DiffRowView
                key={row.key}
                row={row}
                width={width}
                lineNumberDigits={lineNumberDigits}
                showLineNumbers={true}
                showHunkHeaders={true}
                wrapLines={wrap}
                codeHorizontalOffset={0}
                theme={diffTheme}
                selected={false}
                lineCursorColor={index === cursor ? theme.accent : undefined}
                // The live v-range wins over the persistent "in the patch"
                // tint — the range is what the next keypress operates on.
                lineRangeBg={
                  index >= rangeStart && index <= rangeEnd
                    ? theme.cursorBg
                    : includedRows?.has(index)
                      ? theme.panelAlt
                      : undefined
                }
              />
            );
          })}
        </box>
      ))}
      {trailingGap > 0 ? <box style={{ width: "100%", height: trailingGap }} /> : null}
    </box>
  );
}
