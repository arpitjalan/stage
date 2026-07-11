import type { ScrollBoxRenderable } from "@opentui/core";
import { memo, useEffect, useMemo, type RefObject } from "react";
import type { ParsedPatch } from "../../core/patch";
import { fitText, padText } from "../../lib/text";
import { scrollRowIntoView } from "../lib/scroll";
import type { StageTheme } from "../theme";

/** Right-pane chrome for staging mode: title row + scrollbox hosting the editor. */
export function StagingPane({
  cursor,
  anchor,
  path,
  rows,
  scrollRef,
  side,
  theme,
  width,
}: {
  cursor: number;
  anchor: number | null;
  path: string;
  rows: PatchRow[];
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
        focused={false}
        scrollY={true}
        viewportCulling={true}
        rootOptions={{ backgroundColor: theme.panel }}
        wrapperOptions={{ backgroundColor: theme.panel }}
        viewportOptions={{ backgroundColor: theme.panel }}
        contentOptions={{ backgroundColor: theme.panel }}
        verticalScrollbarOptions={{ visible: false }}
        horizontalScrollbarOptions={{ visible: false }}
      >
        <PatchEditor
          cursor={cursor}
          anchor={anchor}
          rows={rows}
          scrollRef={scrollRef}
          theme={theme}
          width={Math.max(20, width - 1)}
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
  scrollRef,
  theme,
  width,
}: {
  cursor: number;
  anchor: number | null;
  rows: PatchRow[];
  scrollRef: RefObject<ScrollBoxRenderable | null>;
  theme: StageTheme;
  width: number;
}) {
  const rangeStart = anchor === null ? cursor : Math.min(anchor, cursor);
  const rangeEnd = anchor === null ? cursor : Math.max(anchor, cursor);
  // Invariant for a given patch: never recompute on cursor moves.
  const numberWidth = useMemo(() => {
    const maxLineNo = rows.reduce(
      (max, row) => (row.type === "line" ? Math.max(max, row.oldNo ?? 0, row.newNo ?? 0) : max),
      1,
    );
    return String(maxLineNo).length;
  }, [rows]);
  const textWidth = Math.max(1, width - (numberWidth * 2 + 5));

  // Keep the cursor row visible, mirroring the sidebar list behavior.
  useEffect(() => {
    const scrollBox = scrollRef.current;
    if (!scrollBox) {
      return;
    }
    scrollRowIntoView(scrollBox, cursor);
  }, [cursor, scrollRef]);

  return (
    <box style={{ width: "100%", flexDirection: "column" }}>
      {rows.map((row, index) => (
        <PatchRowView
          key={
            row.type === "hunk" ? `hunk:${row.hunkIndex}` : `line:${row.hunkIndex}:${row.lineIndex}`
          }
          row={row}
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
  inRange,
  isCursor,
  numberWidth,
  textWidth,
  width,
  theme,
}: {
  row: PatchRow;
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

  return (
    <box style={{ width: "100%", height: 1, flexDirection: "row", backgroundColor: rowBg }}>
      <box
        style={{ width: 1, height: 1, backgroundColor: isCursor ? theme.accent : "transparent" }}
      />
      <text>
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
        <span fg={theme.text}>{fitText(row.text, textWidth)}</span>
      </text>
    </box>
  );
});
