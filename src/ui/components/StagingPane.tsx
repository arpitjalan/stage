import type { ScrollBoxRenderable } from "@opentui/core";
import { useMemo, type RefObject } from "react";
import {
  DiffRowView,
  useHighlightedDiff,
  type AppTheme,
  type HunkDiffFile,
} from "../../hunkdiff/opentui";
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
import type { ChunkTheme } from "../theme";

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
  theme: ChunkTheme;
  diffTheme: AppTheme;
  width: number;
}) {
  const sideLabel = side === "unstaged" ? "UNSTAGED" : "STAGED";
  const sideColor = side === "unstaged" ? theme.modified : theme.added;
  const titleWidth = Math.max(1, width - 2 - sideLabel.length - 3);

  return (
    <PaneShell
      borderColor={theme.accent}
      theme={theme}
      scrollRef={scrollRef}
      header={
        <>
          <text fg={theme.text}>{padText(`Staging: ${path}`, titleWidth)}</text>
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
}: {
  cursor: number;
  anchor: number | null;
  file: HunkDiffFile;
  rowCount: number;
  wrap: boolean;
  scrollRef: RefObject<ScrollBoxRenderable | null>;
  theme: ChunkTheme;
  diffTheme: AppTheme;
  width: number;
}) {
  const internal = stagingInternalFile(file);
  const highlight = useHighlightedDiff({
    file: internal,
    theme: diffTheme,
    shouldLoadHighlight: true,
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

  // A renderer row stream of a different length would put the cursor on the
  // wrong lines; refuse to render (the boundary shows a contained fallback).
  if (rows.length !== rowCount) {
    throw new Error(
      `staging renderer rows out of sync for ${file.path ?? file.id}: rendered ${rows.length}, patch editor expects ${rowCount}`,
    );
  }

  const rangeStart = anchor === null ? cursor : Math.min(anchor, cursor);
  const rangeEnd = anchor === null ? cursor : Math.max(anchor, cursor);

  return (
    <box style={{ width: "100%", flexDirection: "column" }}>
      {rows.map((row, index) => (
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
          lineRangeBg={index >= rangeStart && index <= rangeEnd ? theme.cursorBg : undefined}
        />
      ))}
    </box>
  );
}
