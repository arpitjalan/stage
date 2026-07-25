// Vendored from hunk (https://github.com/modem-dev/hunk, MIT) at 059dd13; local changes marked STAGE:.
import { useMemo } from "react";
import { findMaxLineNumber } from "../ui/diff/codeColumns";
// STAGE: geometry + windower imported for the row-windowed render path.
import { measureDiffSectionGeometry } from "../ui/diff/diffSectionGeometry";
import { buildSplitRows, buildStackRows } from "../ui/diff/pierre";
import { diffMessage, DiffRowView, fitText } from "../ui/diff/renderRows";
import { resolveVisiblePlannedRowWindow } from "../ui/diff/rowWindowing";
import { fileWithinHighlightBudget, useHighlightedDiff } from "../ui/diff/useHighlightedDiff";
import { resolveTheme } from "../ui/themes";
import { toInternalDiffFile } from "./model";
import { overlayDiagnosticSpans, overlayMatchSpans, overlayOffsetSpan } from "./matchOverlay";
import { resolveHighlightSides } from "./highlightSides";
import { resolveLineRangeBg } from "./rowBackground";
import type { HunkDiffBodyProps } from "./types";

/** Render one diff file body without owning navigation, app chrome, or global shortcuts. */
// STAGE: rows kept mounted around the select-mode cursor's window slice, so
// a far jump (</>, page moves) lands on real rows in the same render.
const CURSOR_OVERSCAN_ROWS = 30;

export function HunkDiffBody({
  file,
  layout = "split",
  width,
  theme = "github-dark-default",
  showLineNumbers = true,
  showHunkHeaders = true,
  wrapLines = false,
  horizontalOffset = 0,
  highlight = true,
  selectedHunkIndex = 0,
  visibleBodyBounds,
  fileViewStyle,
  focusLine,
  lineCursor,
  markedLines,
  searchOverlay,
  identCursor,
  diagnostics,
  onCodeClick,
}: HunkDiffBodyProps) {
  const resolvedTheme = resolveTheme(theme, null);
  const internalFile = useMemo(() => (file ? toInternalDiffFile(file) : undefined), [file]);
  // STAGE: giant files render plain — row windowing bounds what MOUNTS,
  // not what shiki builds (see fileWithinHighlightBudget). Single-sided
  // highlighting: skip the old side exactly when no old-side row can render
  // — hints DROPS deletion rows (the gutter carries the signal), and a
  // clean file has none to show in any mode. Modified inplace/diff keeps
  // both sides: deleted lines deserve their colors, and grammar state is
  // line-stateful (correct deletion tokens need the old document walked
  // anyway). The budget counts only what gets highlighted, so full-context
  // file views stop paying for their mirrored, never-rendered old side.
  const highlightSides = resolveHighlightSides(fileViewStyle, file?.stats?.deletions);
  const resolvedHighlighted = useHighlightedDiff({
    file: internalFile,
    theme: resolvedTheme,
    shouldLoadHighlight: highlight && fileWithinHighlightBudget(internalFile, highlightSides),
    sides: highlightSides,
  });
  const rows = useMemo(
    () =>
      internalFile
        ? layout === "split"
          ? buildSplitRows(internalFile, resolvedHighlighted, resolvedTheme)
          : buildStackRows(internalFile, resolvedHighlighted, resolvedTheme, fileViewStyle)
        : [],
    [internalFile, layout, resolvedHighlighted, resolvedTheme, fileViewStyle],
  );
  const lineNumberDigits = useMemo(
    () => String(internalFile ? findMaxLineNumber(internalFile) : 1).length,
    [internalFile],
  );
  // STAGE: review marks are tested once per mounted row — a Set keeps that
  // O(1), and its identity survives re-renders because the caller hands over a
  // memoized array (MainPane derives one per file id).
  const markedLineSet = useMemo(
    () => (markedLines ? new Set(markedLines.lines) : null),
    [markedLines?.lines],
  );

  // STAGE: row windowing. The geometry measures EXACTLY what DiffRowView
  // mounts (same inputs feed both), and its rowBounds align positionally
  // with the built rows — the windower itself falls back to a full render
  // on any count mismatch, so misalignment degrades to the old behavior
  // instead of showing wrong rows. Highlight changes row heights never
  // (colors only), so the geometry stays valid across highlight arrival.
  // With a select-mode cursor, mount (up to) two disjoint slices — viewport
  // and cursor — merged only when they overlap: spanning viewport-to-cursor
  // would mount everything between them, the exact crash windowing prevents
  // (the StagingPane dual-window pattern).
  const windows = useMemo(() => {
    if (!visibleBodyBounds || !internalFile || internalFile.metadata.hunks.length === 0) {
      return null;
    }
    const geometry = measureDiffSectionGeometry(
      internalFile,
      // Mirror the row builder above: anything that is not "split" renders
      // the stack rows, so it must MEASURE the stack rows too.
      layout === "split" ? "split" : "stack",
      showHunkHeaders,
      resolvedTheme,
      width,
      showLineNumbers,
      wrapLines,
      undefined,
      undefined,
      fileViewStyle,
    );
    // The cursor slice is only safe when rows↔geometry align: on a count
    // mismatch the windower falls back to ALL rows per slice, and two such
    // slices would double-mount every row (and collide keys). Misalignment
    // degrades to the plain single-window path instead.
    const aligned = geometry.rowBounds.length === rows.length;
    const cursorBounds = aligned && lineCursor ? geometry.rowBounds[lineCursor.index] : undefined;
    const intervals = cursorBounds
      ? [
          visibleBodyBounds,
          {
            top: cursorBounds.top - CURSOR_OVERSCAN_ROWS,
            height: cursorBounds.height + 2 * CURSOR_OVERSCAN_ROWS,
          },
        ].sort((a, b) => a.top - b.top)
      : [visibleBodyBounds];
    const merged =
      intervals.length === 2 && intervals[0]!.top + intervals[0]!.height >= intervals[1]!.top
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
    return {
      bodyHeight: geometry.bodyHeight,
      slices: merged.map((interval) =>
        resolveVisiblePlannedRowWindow({
          plannedRows: rows,
          sectionGeometry: geometry,
          visibleBodyBounds: interval,
        }),
      ),
    };
  }, [
    visibleBodyBounds,
    internalFile,
    layout,
    showHunkHeaders,
    resolvedTheme,
    width,
    showLineNumbers,
    wrapLines,
    rows,
    fileViewStyle,
    lineCursor?.index,
  ]);

  if (!internalFile) {
    return (
      <box style={{ width: "100%", paddingLeft: 1, paddingRight: 1 }}>
        <text fg={resolvedTheme.muted}>{fitText("No file selected.", Math.max(1, width - 2))}</text>
      </box>
    );
  }

  if (internalFile.metadata.hunks.length === 0) {
    return (
      <box style={{ width: "100%", paddingLeft: 1, paddingRight: 1, paddingBottom: 1 }}>
        <text fg={resolvedTheme.muted}>
          {fitText(diffMessage(internalFile), Math.max(1, width - 2))}
        </text>
      </box>
    );
  }

  // STAGE: with windows, mount only the visible slices and stand in for the
  // skipped rows with exact-height spacers so scroll geometry is unchanged.
  // Slice spacer fields are body-absolute (topSpacerHeight = first mounted
  // row's top), so stitching gaps between slices is plain subtraction. The
  // children stay FLAT — gaps and rows as siblings, rows keyed by row.key —
  // so scrolling reconciles surviving rows instead of remounting a keyed
  // segment subtree (the pre-dual-window behavior, and this is the most
  // expensive subtree in the app).
  let previousEnd = 0;
  const segments = (
    windows
      ? windows.slices.filter((slice) => slice.plannedRows.length > 0)
      : [{ plannedRows: rows, startIndex: 0, topSpacerHeight: 0, bottomSpacerHeight: 0 }]
  ).map((slice) => {
    const gapBefore = Math.max(0, slice.topSpacerHeight - previousEnd);
    previousEnd = windows ? windows.bodyHeight - slice.bottomSpacerHeight : 0;
    return { slice, gapBefore };
  });
  const trailingGap = windows ? Math.max(0, windows.bodyHeight - previousEnd) : 0;

  return (
    // STAGE: onMouseUp forwards a click to the stage layer (MainPane) to place
    // the code-nav cursor; the renderer only delivers the event.
    <box style={{ width: "100%", flexDirection: "column" }} onMouseUp={onCodeClick}>
      {segments.flatMap(({ slice, gapBefore }) => [
        ...(gapBefore > 0
          ? [<box key={`gap:${slice.startIndex}`} style={{ width: "100%", height: gapBefore }} />]
          : []),
        ...slice.plannedRows.map((row, offset) => {
          const absoluteIndex = slice.startIndex + offset;
          // STAGE: the search preview's focus line — the MATCHED KEYWORD is
          // painted (VS Code's model), by splitting the row's highlighted
          // spans at the occurrences. One shallow-copied row per render is
          // nothing (a single row); the wrap layout reflows the split spans.
          const focused =
            focusLine !== undefined &&
            row.type === "stack-line" &&
            row.cell.newLineNumber === focusLine.line;
          // STAGE: the in-view search overlay paints occurrences on EVERY
          // mounted row (a no-op on rows without the query); the current
          // match's row paints them in the STRONG tier instead — no row band
          // (bands mean cursors here; a search match is not one). Old-side
          // lines (deletions) can be current, so the tier keys on side, not
          // just the new line number.
          // STAGE: a review comment's new-side lines, matched exactly like
          // focusLine. A comment made on a pure-deletion selection addresses
          // OLD-side numbers and deliberately paints nothing — the mark's line
          // space is the new side, and no row carries both meanings.
          const marked =
            markedLineSet !== null &&
            row.type === "stack-line" &&
            row.cell.newLineNumber !== undefined &&
            markedLineSet.has(row.cell.newLineNumber);
          const searchCurrent =
            searchOverlay?.current !== undefined &&
            row.type === "stack-line" &&
            (searchOverlay.current.side === "new"
              ? row.cell.newLineNumber === searchOverlay.current.line
              : row.cell.oldLineNumber === searchOverlay.current.line);
          let renderedSpans = row.type === "stack-line" ? row.cell.spans : undefined;
          // STAGE: LSP diagnostics underline their range in the severity color
          // FIRST, so the search/cursor backgrounds painted below still win on
          // a collision (they restamp bg; this one only touches fg/attributes).
          if (diagnostics !== undefined && row.type === "stack-line" && renderedSpans) {
            const lineNumber = row.cell.newLineNumber;
            const marks = diagnostics.filter((mark) => mark.line === lineNumber);
            if (marks.length > 0) {
              renderedSpans = overlayDiagnosticSpans(renderedSpans, marks);
            }
          }
          if (focused && renderedSpans) {
            renderedSpans = overlayMatchSpans(renderedSpans, focusLine!.query, focusLine!.bg);
          }
          if (searchOverlay && renderedSpans) {
            renderedSpans = overlayMatchSpans(
              renderedSpans,
              searchOverlay.query,
              searchCurrent && searchOverlay.current
                ? searchOverlay.current.bg
                : searchOverlay.matchBg,
            );
          }
          // STAGE: the code-nav cursor — paint the identifier's rendered-text
          // span. Applied AFTER search so the cursor wins when both land on the
          // same row; matched by new-side line like focusLine.
          if (
            identCursor !== undefined &&
            row.type === "stack-line" &&
            row.cell.newLineNumber === identCursor.line &&
            renderedSpans
          ) {
            renderedSpans = overlayOffsetSpan(
              renderedSpans,
              identCursor.start,
              identCursor.end,
              identCursor.bg,
            );
          }
          const rendered =
            row.type === "stack-line" && renderedSpans && renderedSpans !== row.cell.spans
              ? { ...row, cell: { ...row.cell, spans: renderedSpans } }
              : row;
          return (
            <box key={row.key} style={{ width: "100%", flexDirection: "column" }}>
              <DiffRowView
                row={rendered}
                width={width}
                lineNumberDigits={lineNumberDigits}
                showLineNumbers={showLineNumbers}
                showHunkHeaders={showHunkHeaders}
                wrapLines={wrapLines}
                codeHorizontalOffset={horizontalOffset}
                theme={resolvedTheme}
                selected={row.hunkIndex === selectedHunkIndex}
                // STAGE: select-mode cursor/range paint, by absolute
                // planned-row index (the same space the geometry measures).
                lineCursorColor={
                  lineCursor && absoluteIndex === lineCursor.index
                    ? lineCursor.cursorColor
                    : undefined
                }
                // STAGE: one background slot, cursor over mark (rowBackground).
                lineRangeBg={resolveLineRangeBg(
                  lineCursor !== undefined &&
                    absoluteIndex >= lineCursor.rangeStart &&
                    absoluteIndex <= lineCursor.rangeEnd,
                  lineCursor?.rangeBg,
                  marked,
                  markedLines?.bg,
                )}
              />
            </box>
          );
        }),
      ])}
      {trailingGap > 0 ? <box style={{ width: "100%", height: trailingGap }} /> : null}
    </box>
  );
}
