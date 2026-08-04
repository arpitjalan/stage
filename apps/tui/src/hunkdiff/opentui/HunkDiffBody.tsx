// Vendored from hunk (https://github.com/modem-dev/hunk, MIT) at 059dd13; local changes marked STAGE:.
import { useMemo } from "react";
import { findMaxLineNumber } from "../ui/diff/codeColumns";
// STAGE: geometry + windower imported for the row-windowed render path.
import { measureDiffSectionGeometry } from "../ui/diff/diffSectionGeometry";
// STAGE: per-file layout (a one-sided file stacks inside a split stream).
import { resolveFileLayout } from "../ui/diff/fileLayout";
import { buildSplitRows, buildStackRows } from "../ui/diff/pierre";
import type { DiffRow, RenderSpan } from "../ui/diff/pierre";
import { diffMessage, DiffRowView, fitText } from "../ui/diff/renderRows";
import { resolveVisiblePlannedRowWindow } from "../ui/diff/rowWindowing";
import { fileWithinHighlightBudget, useHighlightedDiff } from "../ui/diff/useHighlightedDiff";
import { resolveTheme } from "../ui/themes";
import { toInternalDiffFile } from "./model";
import { overlayDiagnosticSpans, overlayMatchSpans, overlayOffsetSpan } from "./matchOverlay";
import { resolveHighlightSides } from "./highlightSides";
import type { HunkDiffBodyProps } from "./types";

/** Render one diff file body without owning navigation, app chrome, or global shortcuts. */
// STAGE: rows kept mounted around the select-mode cursor's window slice, so
// a far jump (</>, page moves) lands on real rows in the same render.
const CURSOR_OVERSCAN_ROWS = 30;

/**
 * STAGE: one paintable code cell inside a mounted row, so the overlays below
 * are layout-blind. A STACK row is one line carrying BOTH line numbers, so it
 * yields a single cell; a split row yields one cell per column and an `empty`
 * filler yields none (there is no line there to paint).
 *
 * `side` is the rebuild KEY, never the match test: an overlay addressing the
 * old side matches on `oldLineNumber`, which on a stack row sits on the same
 * cell as `newLineNumber`. Keying the test on `side` would drop every stack
 * deletion out of the current-match tier.
 */
interface OverlayCell {
  side: "old" | "new";
  spans: RenderSpan[];
  oldLineNumber?: number;
  newLineNumber?: number;
}

function overlayCells(row: DiffRow): OverlayCell[] {
  if (row.type === "stack-line") {
    return [
      {
        side: "new",
        spans: row.cell.spans,
        oldLineNumber: row.cell.oldLineNumber,
        newLineNumber: row.cell.newLineNumber,
      },
    ];
  }
  if (row.type === "split-line") {
    const cells: OverlayCell[] = [];
    if (row.left.kind !== "empty") {
      cells.push({ side: "old", spans: row.left.spans, oldLineNumber: row.left.lineNumber });
    }
    if (row.right.kind !== "empty") {
      cells.push({ side: "new", spans: row.right.spans, newLineNumber: row.right.lineNumber });
    }
    return cells;
  }
  return [];
}

/**
 * STAGE: rebuild a row from the spans each side ended up with. Applied ONCE
 * with both sides at hand — folding one side at a time against the original
 * `row` would throw away the other side's overlay.
 */
function withSpans(row: DiffRow, next: Partial<Record<"old" | "new", RenderSpan[]>>): DiffRow {
  if (row.type === "stack-line") {
    return next.new ? { ...row, cell: { ...row.cell, spans: next.new } } : row;
  }
  if (row.type === "split-line" && (next.old || next.new)) {
    return {
      ...row,
      left: next.old ? { ...row.left, spans: next.old } : row.left,
      right: next.new ? { ...row.right, spans: next.new } : row.right,
    };
  }
  return row;
}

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
  noteDraft,
  notes,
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
  // STAGE: the layout THIS FILE renders under — a created or deleted file
  // stacks inside a split stream (fileLayout.ts). One value for the rows, the
  // measure and the geometry below: the three must agree or the windower
  // slices rows the body never mounted.
  const fileLayout = internalFile ? resolveFileLayout(internalFile, layout) : layout;
  const rows = useMemo(
    () =>
      internalFile
        ? fileLayout === "split"
          ? buildSplitRows(internalFile, resolvedHighlighted, resolvedTheme, notes)
          : buildStackRows(internalFile, resolvedHighlighted, resolvedTheme, fileViewStyle, notes)
        : [],
    [internalFile, fileLayout, resolvedHighlighted, resolvedTheme, fileViewStyle, notes],
  );
  const lineNumberDigits = useMemo(
    () => String(internalFile ? findMaxLineNumber(internalFile) : 1).length,
    [internalFile],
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
      fileLayout === "split" ? "split" : "stack",
      showHunkHeaders,
      resolvedTheme,
      width,
      showLineNumbers,
      wrapLines,
      undefined,
      undefined,
      fileViewStyle,
      // STAGE: cards are ROWS — the geometry must count them, or every row
      // below a card windows and scrolls at the wrong offset.
      notes,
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
    fileLayout,
    showHunkHeaders,
    resolvedTheme,
    width,
    showLineNumbers,
    wrapLines,
    rows,
    fileViewStyle,
    notes,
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
          // STAGE: every span overlay runs PER CELL, so a split row's two
          // columns each get their own paint. Replacements accumulate into
          // `replaced` and the row is rebuilt once at the end — rebuilding per
          // side against the original row would discard the first side's work.
          const replaced: Partial<Record<"old" | "new", RenderSpan[]>> = {};
          for (const cell of overlayCells(row)) {
            let renderedSpans = cell.spans;
            // STAGE: LSP diagnostics underline their range in the severity
            // color FIRST, so the search/cursor backgrounds painted below still
            // win on a collision (they restamp bg; this one only touches
            // fg/attributes). New-side lines only — the marks address the
            // worktree file, so an old-side cell has nothing to underline.
            if (diagnostics !== undefined && cell.newLineNumber !== undefined) {
              const marks = diagnostics.filter((mark) => mark.line === cell.newLineNumber);
              if (marks.length > 0) {
                renderedSpans = overlayDiagnosticSpans(renderedSpans, marks);
              }
            }
            // STAGE: the search preview's focus line — the MATCHED KEYWORD is
            // painted (VS Code's model), by splitting the row's highlighted
            // spans at the occurrences. New-side by construction.
            if (focusLine !== undefined && cell.newLineNumber === focusLine.line) {
              renderedSpans = overlayMatchSpans(renderedSpans, focusLine.query, focusLine.bg);
            }
            // STAGE: the in-view search overlay paints occurrences on EVERY
            // mounted cell (a no-op on cells without the query); the current
            // match's cell paints them in the STRONG tier instead — no row band
            // (bands mean cursors here; a search match is not one). Old-side
            // lines (deletions) can be current, so the tier reads the line
            // number belonging to the match's side.
            if (searchOverlay) {
              const current = searchOverlay.current;
              const currentLine =
                current === undefined
                  ? undefined
                  : current.side === "new"
                    ? cell.newLineNumber
                    : cell.oldLineNumber;
              renderedSpans = overlayMatchSpans(
                renderedSpans,
                searchOverlay.query,
                current !== undefined && currentLine === current.line
                  ? current.bg
                  : searchOverlay.matchBg,
              );
            }
            // STAGE: the code-nav cursor — paint the identifier's rendered-text
            // span. Applied AFTER search so the cursor wins when both land on
            // the same cell; matched by new-side line like focusLine.
            if (identCursor !== undefined && cell.newLineNumber === identCursor.line) {
              renderedSpans = overlayOffsetSpan(
                renderedSpans,
                identCursor.start,
                identCursor.end,
                identCursor.bg,
              );
            }
            if (renderedSpans !== cell.spans) {
              replaced[cell.side] = renderedSpans;
            }
          }
          const rendered = withSpans(row, replaced);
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
                lineRangeBg={
                  lineCursor !== undefined &&
                  absoluteIndex >= lineCursor.rangeStart &&
                  absoluteIndex <= lineCursor.rangeEnd
                    ? lineCursor.rangeBg
                    : undefined
                }
                // STAGE: the column the cursor addresses, so a split row paints
                // one pane. Absent on a stack cursor — then the paint covers
                // the row, which is what a stack row IS.
                cursorSide={lineCursor?.side}
                // STAGE: only the composing card gets the handlers; every other
                // row sees undefined, so the memo comparator stays quiet.
                draft={row.type === "note" && row.draft === true ? noteDraft : undefined}
              />
            </box>
          );
        }),
      ])}
      {trailingGap > 0 ? <box style={{ width: "100%", height: trailingGap }} /> : null}
    </box>
  );
}
