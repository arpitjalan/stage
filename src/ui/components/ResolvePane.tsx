import type { ScrollBoxRenderable } from "@opentui/core";
import { useMemo, type RefObject } from "react";
import type { ConflictBlockRows } from "../../core/conflicts";
import {
  DiffRowView,
  useHighlightedDiff,
  type AppTheme,
  type HunkDiffFile,
} from "../../hunkdiff/opentui";
import { fileWithinHighlightBudget } from "../../hunkdiff/ui/diff/useHighlightedDiff";
import { resolveVisiblePlannedRowWindow } from "../../hunkdiff/ui/diff/rowWindowing";
import { padText } from "../../lib/text";
import { useScrollRowIntoView } from "../lib/scroll";
import { useScrollViewport } from "../lib/scrollViewport";
import { resolveRowBounds, resolveRows } from "../lib/resolveView";
import { stagingInternalFile, stagingLineNumberDigits, stagingViewWidth } from "../lib/stagingView";
import { PaneShell } from "./PaneShell";
import type { StageTheme } from "../theme";

/** Rows kept mounted beyond the viewport (block jumps land ready). */
const RESOLVE_OVERSCAN_ROWS = 40;

/** Right-pane chrome for the conflict resolve mode. */
export function ResolvePane({
  path,
  file,
  bodyRows,
  blockRows,
  active,
  side,
  sideEmpty,
  oursLabel,
  theirsLabel,
  scrollRef,
  wrap,
  theme,
  diffTheme,
  width,
}: {
  path: string;
  /** The full-context conflict lens in hunkdiff's public file model. */
  file: HunkDiffFile;
  bodyRows: number;
  blockRows: ConflictBlockRows[];
  active: number;
  side: "ours" | "theirs";
  /** The active side has NO lines — a pick would delete the other side. */
  sideEmpty: boolean;
  oursLabel: string;
  theirsLabel: string;
  scrollRef: RefObject<ScrollBoxRenderable | null>;
  wrap: boolean;
  theme: StageTheme;
  diffTheme: AppTheme;
  width: number;
}) {
  const counter = `${Math.min(active + 1, blockRows.length)}/${blockRows.length}`;
  // Name what space would take — the ONLY signal that works when the picked
  // side is empty (there are no rows to highlight then, and picking an empty
  // side deletes the other side's lines).
  const sideTag =
    side === "ours" ? `⊖ ${oursLabel || "current"}` : `⊕ ${theirsLabel || "incoming"}`;
  const sideText = sideEmpty ? `take ${sideTag}: EMPTY (deletes the block)` : `take ${sideTag}`;
  const tail = `${sideText} · ${counter}`;
  const titleWidth = Math.max(1, width - 2 - tail.length - 3);

  return (
    <PaneShell
      borderColor={theme.accent}
      theme={theme}
      scrollRef={scrollRef}
      header={
        <>
          <text fg={theme.text}>{padText(`Resolve: ${path}`, titleWidth)}</text>
          <text fg={sideEmpty ? theme.removed : side === "ours" ? theme.removed : theme.added}>
            {`  ${sideText}`}
          </text>
          <text fg={theme.muted}>{` · ${counter} `}</text>
        </>
      }
    >
      <ResolveView
        file={file}
        bodyRows={bodyRows}
        blockRows={blockRows}
        active={active}
        side={side}
        scrollRef={scrollRef}
        wrap={wrap}
        theme={theme}
        diffTheme={diffTheme}
        width={stagingViewWidth(width)}
      />
    </PaneShell>
  );
}

/**
 * The block-addressable resolve view: the lens's stack rows with the ACTIVE
 * conflict's picked side highlighted. Same dual-window mounting as
 * StagingView (viewport slice + active-block slice), same reasoning: a jump
 * must show its destination in the render that moves the cursor, and the
 * two windows must stay disjoint or a far jump mounts everything between.
 */
function ResolveView({
  file,
  bodyRows,
  blockRows,
  active,
  side,
  scrollRef,
  wrap,
  theme,
  diffTheme,
  width,
}: {
  file: HunkDiffFile;
  bodyRows: number;
  blockRows: ConflictBlockRows[];
  active: number;
  side: "ours" | "theirs";
  scrollRef: RefObject<ScrollBoxRenderable | null>;
  wrap: boolean;
  theme: StageTheme;
  diffTheme: AppTheme;
  width: number;
}) {
  const internal = stagingInternalFile(file);
  const highlight = useHighlightedDiff({
    file: internal,
    theme: diffTheme,
    shouldLoadHighlight: fileWithinHighlightBudget(internal),
  });
  const rows = useMemo(() => resolveRows(file, highlight, diffTheme), [file, highlight, diffTheme]);
  const lineNumberDigits = stagingLineNumberDigits(file);
  const bounds = useMemo(
    () => resolveRowBounds(file, diffTheme, width, wrap, bodyRows),
    [file, diffTheme, width, wrap, bodyRows],
  );

  const block = blockRows[Math.min(active, blockRows.length - 1)];
  const activeRange = block ? block[side] : undefined;
  const blockFirstRow = block ? Math.min(block.ours[0], block.theirs[0]) : 0;
  const blockLastRow = block ? Math.max(block.ours[1], block.theirs[1]) - 1 : 0;
  const blockTop = bounds[blockFirstRow]?.top ?? 0;
  const blockEndBound = bounds[Math.max(blockFirstRow, blockLastRow)];
  const blockHeight = blockEndBound ? blockEndBound.top + blockEndBound.height - blockTop : 1;
  // Follow the ACTIVE SIDE, not the block: a block taller than the viewport
  // clamps to the followed range's top, so flipping j/k must bring the side
  // the pick would take into view — never a blind pick. An EMPTY side has no
  // rows; fall back to the whole block (the header names the empty pick).
  const sideFirstRow = activeRange && activeRange[0] < activeRange[1] ? activeRange[0] : undefined;
  const sideEndBound =
    sideFirstRow !== undefined ? bounds[Math.max(sideFirstRow, activeRange![1] - 1)] : undefined;
  const followTop = sideFirstRow !== undefined ? (bounds[sideFirstRow]?.top ?? 0) : blockTop;
  const followHeight = sideEndBound
    ? sideEndBound.top + sideEndBound.height - followTop
    : blockHeight;
  useScrollRowIntoView(scrollRef, followTop, { height: followHeight });

  const scrollViewport = useScrollViewport(scrollRef, file.id);
  const viewportHeight = scrollViewport.height > 0 ? scrollViewport.height : 200;
  const lastBound = bounds[bounds.length - 1];
  const bodyHeight = lastBound ? lastBound.top + lastBound.height : 0;
  const intervals: Array<{ top: number; height: number }> = [
    {
      top: scrollViewport.top - RESOLVE_OVERSCAN_ROWS,
      height: viewportHeight + 2 * RESOLVE_OVERSCAN_ROWS,
    },
    {
      top: followTop - RESOLVE_OVERSCAN_ROWS,
      height: followHeight + 2 * RESOLVE_OVERSCAN_ROWS,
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

  // A renderer row stream of a different length would highlight (and pick)
  // the wrong lines; refuse to render. AFTER every hook (Rules of Hooks on
  // the exact transient this guards).
  if (rows.length !== bodyRows) {
    throw new Error(
      `resolve renderer rows out of sync for ${file.path ?? file.id}: rendered ${rows.length}, lens expects ${bodyRows}`,
    );
  }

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
            const inActiveSide =
              activeRange !== undefined && index >= activeRange[0] && index < activeRange[1];
            const inActiveBlock = block
              ? (index >= block.ours[0] && index < block.ours[1]) ||
                (index >= block.theirs[0] && index < block.theirs[1])
              : false;
            return (
              <DiffRowView
                key={row.key}
                row={row}
                width={width}
                lineNumberDigits={lineNumberDigits}
                showLineNumbers={true}
                showHunkHeaders={false}
                wrapLines={wrap}
                codeHorizontalOffset={0}
                theme={diffTheme}
                selected={false}
                lineCursorColor={inActiveBlock ? theme.accent : undefined}
                lineRangeBg={inActiveSide ? theme.cursorBg : undefined}
              />
            );
          })}
        </box>
      ))}
      {trailingGap > 0 ? <box style={{ width: "100%", height: trailingGap }} /> : null}
    </box>
  );
}
