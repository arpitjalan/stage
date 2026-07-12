import type { ScrollBoxRenderable } from "@opentui/core";
import { memo, useMemo, type RefObject } from "react";
import type { ParsedPatch } from "../../core/patch";
import { clampIndex } from "../../lib/list";
import { fitText, padText, wrapText } from "../../lib/text";
import { fitTokens, wrapTokens, type CodeToken } from "../lib/highlight";
import { scrollboxChrome, useScrollRowIntoView } from "../lib/scroll";
import type { StageTheme } from "../theme";

/** Right-pane chrome for staging mode: title row + scrollbox hosting the editor. */
export function StagingPane({
  cursor,
  anchor,
  path,
  rows,
  tokens,
  wrap,
  scrollRef,
  side,
  theme,
  width,
}: {
  cursor: number;
  anchor: number | null;
  path: string;
  rows: PatchRow[];
  tokens: Array<CodeToken[] | undefined> | null;
  /** Wrap long code lines onto continuation rows instead of clipping. */
  wrap: boolean;
  scrollRef: RefObject<ScrollBoxRenderable | null>;
  side: "unstaged" | "staged";
  theme: StageTheme;
  width: number;
}) {
  const sideLabel = side === "unstaged" ? "UNSTAGED" : "STAGED";
  const sideColor = side === "unstaged" ? theme.modified : theme.added;
  const titleWidth = Math.max(1, width - 2 - sideLabel.length - 3);

  return (
    <box
      style={{
        flexGrow: 1,
        flexBasis: 0,
        height: "100%",
        flexDirection: "column",
        backgroundColor: theme.panel,
        border: ["top"],
        borderColor: theme.accent,
      }}
    >
      <box style={{ width: "100%", height: 1, paddingLeft: 1, flexDirection: "row" }}>
        <text fg={theme.text}>{padText(`Staging: ${path}`, titleWidth)}</text>
        <text fg={sideColor}>{`  ${sideLabel} `}</text>
      </box>
      <scrollbox
        ref={scrollRef}
        width="100%"
        style={{ flexGrow: 1, flexBasis: 0 }}
        viewportCulling={true}
        {...scrollboxChrome(theme)}
      >
        <PatchEditor
          cursor={cursor}
          anchor={anchor}
          rows={rows}
          tokens={tokens}
          wrap={wrap}
          scrollRef={scrollRef}
          theme={theme}
          width={stagingEditorWidth(width)}
        />
      </scrollbox>
    </box>
  );
}

/** One navigable row in the patch editor: a hunk header or a diff line. */
export type PatchRow =
  | { type: "hunk"; hunkIndex: number; label: string }
  | {
      type: "line";
      hunkIndex: number;
      /** Index into ParsedPatch.hunks[hunkIndex].lines. */
      lineIndex: number;
      kind: "context" | "add" | "del";
      oldNo: number | null;
      newNo: number | null;
      text: string;
    };

/** PatchEditor's width inside StagingPane (one column of pane chrome). */
export function stagingEditorWidth(paneWidth: number) {
  return Math.max(20, paneWidth - 1);
}

/** The content-column width for a given editor width (numbers gutter + sign). */
export function patchTextWidth(rows: PatchRow[], width: number) {
  const maxLineNo = rows.reduce(
    (max, row) => (row.type === "line" ? Math.max(max, row.oldNo ?? 0, row.newNo ?? 0) : max),
    1,
  );
  const numberWidth = String(maxLineNo).length;
  return { numberWidth, textWidth: Math.max(1, width - (numberWidth * 2 + 5)) };
}

/**
 * Visual height of one row when wrapping. MUST agree with PatchRowView's
 * rendered line count (both sides derive breaks from wrapText over the same
 * sanitized text; wrapTokens partitions identically) — cursor scrolling and
 * page strides drift otherwise.
 */
export function patchRowHeight(row: PatchRow, textWidth: number) {
  return row.type === "hunk" ? 1 : wrapText(row.text, textWidth).length;
}

/** Flatten a parsed patch into cursor-addressable rows with computed line numbers. */
export function buildPatchRows(patch: ParsedPatch): PatchRow[] {
  const rows: PatchRow[] = [];

  patch.hunks.forEach((hunk, hunkIndex) => {
    rows.push({
      type: "hunk",
      hunkIndex,
      label: `@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@${hunk.heading}`,
    });

    let oldNo = hunk.oldStart;
    let newNo = hunk.newStart;
    hunk.lines.forEach((line, lineIndex) => {
      rows.push({
        type: "line",
        hunkIndex,
        lineIndex,
        kind: line.kind,
        oldNo: line.kind === "add" ? null : oldNo,
        newNo: line.kind === "del" ? null : newNo,
        text: line.text,
      });
      if (line.kind !== "add") {
        oldNo += 1;
      }
      if (line.kind !== "del") {
        newNo += 1;
      }
    });
  });

  return rows;
}

/**
 * Stage's own line-addressable patch view for staging mode. Rendered unified-only
 * (like lazygit's staging panel): hunkdiff's pretty read-only stream stays for
 * browsing, this view exists so a cursor can pick hunks and lines to operate on.
 */
export function PatchEditor({
  cursor,
  anchor,
  rows,
  tokens,
  wrap = false,
  scrollRef,
  theme,
  width,
}: {
  cursor: number;
  anchor: number | null;
  rows: PatchRow[];
  tokens: Array<CodeToken[] | undefined> | null;
  wrap?: boolean;
  scrollRef: RefObject<ScrollBoxRenderable | null>;
  theme: StageTheme;
  width: number;
}) {
  const rangeStart = anchor === null ? cursor : Math.min(anchor, cursor);
  const rangeEnd = anchor === null ? cursor : Math.max(anchor, cursor);
  // Invariant for a given patch: never recompute on cursor moves.
  const { numberWidth, textWidth } = useMemo(() => patchTextWidth(rows, width), [rows, width]);

  // Wrapped rows are taller than one cell, so cursor scrolling needs each
  // row's visual offset (prefix sums of heights) instead of its index. The
  // duplicate wrap pass here (PatchRowView wraps again to render) is
  // deliberate: sharing the lines through props would break row memoization
  // for a cost that only appears on reload/resize.
  const rowOffsets = useMemo(() => {
    if (!wrap) {
      return null;
    }
    const offsets = Array.from<number>({ length: rows.length + 1 });
    let top = 0;
    rows.forEach((row, index) => {
      offsets[index] = top;
      top += patchRowHeight(row, textWidth);
    });
    offsets[rows.length] = top;
    return offsets;
  }, [wrap, rows, textWidth]);

  // Keep the cursor row visible, mirroring the sidebar list behavior. The
  // cursor is clamped for the transient render where rows shrank first.
  const safeCursor = clampIndex(cursor, rows.length);
  const cursorTop = rowOffsets ? (rowOffsets[safeCursor] ?? 0) : safeCursor;
  const cursorHeight = rowOffsets
    ? Math.max(1, (rowOffsets[safeCursor + 1] ?? cursorTop + 1) - cursorTop)
    : 1;
  useScrollRowIntoView(scrollRef, cursorTop, { height: cursorHeight });

  return (
    <box style={{ width: "100%", flexDirection: "column" }}>
      {rows.map((row, index) => (
        <PatchRowView
          key={
            row.type === "hunk" ? `hunk:${row.hunkIndex}` : `line:${row.hunkIndex}:${row.lineIndex}`
          }
          row={row}
          tokens={tokens?.[index] ?? null}
          wrap={wrap}
          inRange={index >= rangeStart && index <= rangeEnd}
          isCursor={index === cursor}
          numberWidth={numberWidth}
          textWidth={textWidth}
          width={width}
          theme={theme}
        />
      ))}
    </box>
  );
}

/** One patch row, memoized: cursor moves reconcile only the rows that changed. */
const PatchRowView = memo(function PatchRowView({
  row,
  tokens,
  wrap,
  inRange,
  isCursor,
  numberWidth,
  textWidth,
  width,
  theme,
}: {
  row: PatchRow;
  /** Syntax tokens for this row; null/empty = plain text render. */
  tokens: CodeToken[] | null;
  wrap: boolean;
  inRange: boolean;
  isCursor: boolean;
  numberWidth: number;
  textWidth: number;
  width: number;
  theme: StageTheme;
}) {
  if (row.type === "hunk") {
    return (
      <box
        style={{
          width: "100%",
          height: 1,
          flexDirection: "row",
          backgroundColor: inRange ? theme.cursorBg : theme.panelAlt,
        }}
      >
        <box
          style={{ width: 1, height: 1, backgroundColor: isCursor ? theme.accent : "transparent" }}
        />
        <text fg={theme.modified}>{fitText(row.label, Math.max(1, width - 2))}</text>
      </box>
    );
  }

  const rowBg = inRange
    ? theme.cursorBg
    : row.kind === "add"
      ? theme.addedBg
      : row.kind === "del"
        ? theme.removedBg
        : theme.panel;
  const sign = row.kind === "add" ? "+" : row.kind === "del" ? "-" : " ";
  const signColor =
    row.kind === "add" ? theme.added : row.kind === "del" ? theme.removed : theme.muted;

  const gutter = (
    <>
      <span fg={theme.muted}>
        {padText(row.oldNo === null ? "" : String(row.oldNo), numberWidth)}
      </span>
      <span> </span>
      <span fg={theme.muted}>
        {padText(row.newNo === null ? "" : String(row.newNo), numberWidth)}
      </span>
      <span> </span>
      <span fg={signColor}>{sign}</span>
      <span> </span>
    </>
  );

  if (!wrap) {
    return (
      <box style={{ width: "100%", height: 1, flexDirection: "row", backgroundColor: rowBg }}>
        <box
          style={{ width: 1, height: 1, backgroundColor: isCursor ? theme.accent : "transparent" }}
        />
        <text>
          {gutter}
          {/* Both branches render SANITIZED text: tokens were built from
              sanitizeLine(row.text) in tokenizePatchRows, and fitText sanitizes
              internally — edits to either branch must keep that agreement. */}
          {tokens && tokens.length > 0 ? (
            fitTokens(tokens, textWidth).map((token, index) => (
              // Index keys are fine: token arrays are immutable per row.
              <span key={index} fg={token.color ?? theme.text}>
                {token.content}
              </span>
            ))
          ) : (
            <span fg={theme.text}>{fitText(row.text, textWidth)}</span>
          )}
        </text>
      </box>
    );
  }

  // Wrapped: one logical row spans N visual lines; continuations render under
  // the content column with a blank gutter. The cursor bar and row tint cover
  // the full span. Line breaks must agree with PatchEditor's rowOffsets, so
  // both sides derive them from wrapText over the same (sanitized) text.
  const lines: CodeToken[][] =
    tokens && tokens.length > 0
      ? wrapTokens(tokens, textWidth)
      : wrapText(row.text, textWidth).map((text) => [{ content: text }]);
  const gutterPad = " ".repeat(numberWidth * 2 + 4);

  return (
    <box
      style={{ width: "100%", height: lines.length, flexDirection: "row", backgroundColor: rowBg }}
    >
      <box
        style={{
          width: 1,
          height: lines.length,
          backgroundColor: isCursor ? theme.accent : "transparent",
        }}
      />
      <box style={{ flexGrow: 1, flexDirection: "column" }}>
        {lines.map((lineTokens, lineIndex) => (
          <text key={lineIndex}>
            {lineIndex === 0 ? gutter : <span>{gutterPad}</span>}
            {lineTokens.map((token, index) => (
              <span key={index} fg={token.color ?? theme.text}>
                {token.content}
              </span>
            ))}
          </text>
        ))}
      </box>
    </box>
  );
});
