// Vendored from hunk (https://github.com/modem-dev/hunk, MIT) at 059dd13; substantially rewritten
// by stage: agent notes, add-note affordances, and copy-selection highlighting excised throughout;
// staging cursor/range rendering and the file-view gutter added. Inline change markers are not
// maintained in this file — diff against upstream @059dd13 for exact provenance.
import { memo, useEffect, useRef, type ReactNode } from "react";
import type { TextareaRenderable } from "@opentui/core";
import type { DiffFile } from "../../core/types";
import type { AppTheme } from "../themes";
import {
  resolveSplitCellGeometry,
  resolveSplitPaneWidths,
  resolveStackCellGeometry,
} from "./codeColumns";
import { gapKey } from "./expandCollapsedRows";
import {
  NOTE_CARD_DRAFT_CHROME,
  noteCardDraftRows,
  noteCardLayout,
  noteCardLines,
} from "./noteCard";
import type { DiffRow, RenderSpan, SplitLineCell, StackLineCell } from "./pierre";
import {
  diffRailMarker,
  dimRailColor,
  neutralRailColor,
  splitCellPalette,
  splitGutterText,
  splitLeftRailColor,
  splitRightRailColor,
  stackCellPalette,
  stackGutterSignIndex,
  stackGutterText,
  stackRailColor,
} from "./rowStyle";
import { type PlannedReviewRow } from "./reviewRenderPlan";
import { sanitizeTerminalLine, sanitizeTerminalSpans } from "../../lib/terminalText";
import { measureTextWidth, padText as padTextByWidth, sliceTextByWidth } from "../lib/text";

// STAGE: the callbacks a composing card needs. Threaded as PROPS, never put on
// the row: a closure on the row changes its identity every render, which would
// rebuild every row in the file. Only the draft BODY lives on the row, and that
// must invalidate — it is what the height is measured from.
export interface NoteDraftHandlers {
  /** Fires per keystroke; the host stores it and the row re-measures. */
  onInput: (body: string) => void;
  onSave: () => void;
  onCancel: () => void;
}

/**
 * STAGE: a review card being COMPOSED — a focused textarea sized to exactly
 * noteCardDraftRows, plus one footer row. The measurer adds the same chrome to
 * the same function, so the row's height is right on the frame the character
 * lands rather than one behind.
 *
 * A component, not a render helper, because opentui's ContentChangeEvent
 * carries no payload: the current text has to be read back off the renderable,
 * which needs a ref.
 */
function NoteDraftCard({
  row,
  draft,
  place,
  width,
  theme,
}: {
  row: Extract<DiffRow, { type: "note" }>;
  draft: NoteDraftHandlers;
  place: { left: number; prefix: string; textWidth: number };
  width: number;
  theme: AppTheme;
}) {
  const textareaRef = useRef<TextareaRenderable | null>(null);
  // Editing an existing comment seeds the body, and a textarea opens with the
  // caret at offset 0 — so the first keystroke would land BEFORE the text
  // ("EXTRA" + "original"). A comment body is prose you continue; put the caret
  // after it. Keyed on the row so it runs once per composer, not per keystroke.
  useEffect(() => {
    const textarea = textareaRef.current;
    if (textarea && textarea.plainText.length > 0) {
      textarea.cursorOffset = textarea.plainText.length;
    }
  }, [row.noteId]);
  const rows = noteCardDraftRows(row.body, width, row.layout);
  const indent = place.left + place.prefix.length;
  return (
    <box style={{ width: "100%", flexDirection: "column" }}>
      <box style={{ width: "100%", height: rows, flexDirection: "row" }}>
        {place.left > 0 ? <text>{" ".repeat(place.left)}</text> : null}
        <text fg={theme.noteBorder}>{place.prefix}</text>
        <textarea
          ref={textareaRef}
          style={{ width: Math.max(1, place.textWidth), height: rows }}
          initialValue={row.body}
          placeholder="what should the agent change here?"
          focused={true}
          backgroundColor={theme.noteBackground}
          textColor={theme.text}
          focusedBackgroundColor={theme.noteBackground}
          focusedTextColor={theme.text}
          onContentChange={() => draft.onInput(textareaRef.current?.plainText ?? "")}
        />
      </box>
      <box style={{ width: "100%", height: 1, flexDirection: "row" }}>
        {indent > 0 ? <text>{" ".repeat(indent)}</text> : null}
        <text>
          <span fg={theme.muted}>{`${row.label} · `}</span>
          <span fg={theme.noteBorder}>ctrl+s</span>
          <span fg={theme.muted}> save · </span>
          <span fg={theme.noteBorder}>esc</span>
          <span fg={theme.muted}> cancel</span>
        </text>
      </box>
    </box>
  );
}

/** Clamp a label to one terminal row with an ellipsis. */
export function fitText(text: string, width: number) {
  const safeText = sanitizeTerminalLine(text);
  if (width <= 0) {
    return "";
  }

  if (measureTextWidth(safeText) <= width) {
    return safeText;
  }

  if (width === 1) {
    return "…";
  }

  return `${sliceTextByWidth(safeText, 0, width - 1).text}…`;
}

/** Append a styled span while preserving color-run coalescing. */
function appendRenderSpan(target: RenderSpan[], span: RenderSpan) {
  const previous = target.at(-1);
  // STAGE: attributes are part of the run identity (see mergeSpan in pierre.ts)
  // — both sliceSpansWindow and wrapSpans coalesce through here.
  if (
    previous &&
    previous.fg === span.fg &&
    previous.bg === span.bg &&
    previous.attributes === span.attributes
  ) {
    previous.text += span.text;
  } else {
    target.push(span);
  }
}

/** Slice styled spans to one visible window while preserving color runs. */
function sliceSpansWindow(spans: RenderSpan[], offset: number, width: number) {
  if (width <= 0) {
    return {
      spans: [] as RenderSpan[],
      usedWidth: 0,
    };
  }

  const sliced: RenderSpan[] = [];
  let remainingOffset = Math.max(0, offset);
  let remaining = width;
  let usedWidth = 0;

  for (const span of spans) {
    if (remaining <= 0) {
      break;
    }

    const spanWidth = measureTextWidth(span.text);
    if (spanWidth === 0) {
      appendRenderSpan(sliced, span);
      continue;
    }

    if (remainingOffset >= spanWidth) {
      remainingOffset -= spanWidth;
      continue;
    }

    const visible = sliceTextByWidth(span.text, remainingOffset, remaining);
    remainingOffset = 0;

    if (visible.text.length === 0) {
      continue;
    }

    const nextSpan = {
      ...span,
      text: visible.text,
    };

    appendRenderSpan(sliced, nextSpan);

    remaining -= visible.width;
    usedWidth += visible.width;
  }

  return {
    spans: sliced,
    usedWidth,
  };
}

const marker = diffRailMarker;

// STAGE: the split view's right-hand rail glyph. Named because the code-offset
// mapping below has to reproduce the rail width the render path reserves, and
// a second literal is a silent way for the two to drift apart.
const SPLIT_RIGHT_RAIL = "▌";

/** Render a fixed-width inline span sequence for one diff cell. */
// overrideBg added — staging range highlight must flatten every cell background,
// including word-diff emphasis spans that carry their own bg.
function renderInlineSpans(
  spans: RenderSpan[],
  width: number,
  fallbackColor: string,
  fallbackBg: string,
  keyPrefix: string,
  horizontalOffset = 0,
  overrideBg?: string,
) {
  const { spans: trimmed, usedWidth } = sliceSpansWindow(
    sanitizeTerminalSpans(spans),
    horizontalOffset,
    width,
  );

  const elements: ReactNode[] = [];
  let elementIndex = 0;

  for (const span of trimmed) {
    elements.push(
      // STAGE: attributes forwarded so a diagnostic's UNDERLINE bit reaches
      // opentui's TextNode (the frame buffer honors it end-to-end).
      <span
        key={`${keyPrefix}:${elementIndex++}`}
        fg={span.fg ?? fallbackColor}
        bg={overrideBg ?? span.bg ?? fallbackBg}
        attributes={span.attributes}
      >
        {span.text}
      </span>,
    );
  }

  if (width - usedWidth > 0) {
    elements.push(
      // padding participates in the staging range highlight override
      <span key={`${keyPrefix}:pad`} fg={fallbackColor} bg={overrideBg ?? fallbackBg}>
        {" ".repeat(width - usedWidth)}
      </span>,
    );
  }

  return <>{elements}</>;
}

interface WrappedCellLine {
  gutterText: string;
  spans: RenderSpan[];
}

interface WrappedCellLayout {
  gutterWidth: number;
  contentWidth: number;
  palette: ReturnType<typeof splitCellPalette> | ReturnType<typeof stackCellPalette>;
  lines: WrappedCellLine[];
  // stack cells only — where the sign sits, so the wrapped renderer
  // can color it with palette.signColor (see renderStackCell).
  signIndex?: number;
}

/** Wrap styled spans into visual lines while preserving color runs across splits. */
function wrapSpans(spans: RenderSpan[], width: number) {
  if (width <= 0) {
    return [[]] as RenderSpan[][];
  }

  const lines: RenderSpan[][] = [[]];
  let current = lines[0]!;
  let remaining = width;

  for (const span of sanitizeTerminalSpans(spans)) {
    const spanWidth = measureTextWidth(span.text);
    if (spanWidth === 0) {
      // The sanitizer may reuse its input spans, while wrapping can merge runs.
      appendRenderSpan(current, { ...span });
      continue;
    }

    let offset = 0;

    while (offset < spanWidth) {
      if (remaining <= 0) {
        current = [];
        lines.push(current);
        remaining = width;
      }

      const visible = sliceTextByWidth(span.text, offset, remaining);
      if (visible.width === 0) {
        // A single wide cluster cannot fit in the remaining cells; continue on the next row.
        current = [];
        lines.push(current);
        remaining = width;
        const forced = sliceTextByWidth(span.text, offset, width);
        if (forced.width === 0) {
          break;
        }
        const nextSpan = {
          ...span,
          text: forced.text,
        };
        current.push(nextSpan);
        offset += forced.width;
        remaining = Math.max(0, width - forced.width);
        continue;
      }

      const nextSpan = {
        ...span,
        text: visible.text,
      };
      appendRenderSpan(current, nextSpan);

      offset += visible.width;
      remaining -= visible.width;
    }
  }

  return lines;
}

/** Build wrapped split-cell gutter/content lines while keeping continuation gutters blank. */
function buildWrappedSplitCell(
  cell: SplitLineCell,
  width: number,
  lineNumberDigits: number,
  showLineNumbers: boolean,
  prefixWidth: number,
  theme: AppTheme,
) {
  const palette = splitCellPalette(cell.kind, theme);
  const { gutterWidth, contentWidth } = resolveSplitCellGeometry(
    width,
    lineNumberDigits,
    showLineNumbers,
    prefixWidth,
  );
  const firstGutterText = splitGutterText(cell, lineNumberDigits, showLineNumbers).padEnd(
    gutterWidth,
  );
  const wrappedSpans = wrapSpans(cell.spans, contentWidth);

  return {
    gutterWidth,
    contentWidth,
    palette,
    lines: wrappedSpans.map((spans, index) => ({
      gutterText: index === 0 ? firstGutterText : " ".repeat(gutterWidth),
      spans,
    })),
  } satisfies WrappedCellLayout;
}

/** Build wrapped stack-cell gutter/content lines while keeping continuation gutters blank. */
function buildWrappedStackCell(
  cell: StackLineCell,
  width: number,
  lineNumberDigits: number,
  showLineNumbers: boolean,
  prefixWidth: number,
  theme: AppTheme,
) {
  const palette = stackCellPalette(cell.kind, theme, undefined, cell.hint);
  const { gutterWidth, contentWidth } = resolveStackCellGeometry(
    width,
    lineNumberDigits,
    showLineNumbers,
    prefixWidth,
    cell.singleGutter !== undefined,
  );
  const firstGutterText = stackGutterText(cell, lineNumberDigits, showLineNumbers).padEnd(
    gutterWidth,
  );
  const wrappedSpans = wrapSpans(cell.spans, contentWidth);

  return {
    gutterWidth,
    contentWidth,
    palette,
    signIndex: stackGutterSignIndex(cell, lineNumberDigits, showLineNumbers),
    lines: wrappedSpans.map((spans, index) => ({
      gutterText: index === 0 ? firstGutterText : " ".repeat(gutterWidth),
      spans,
    })),
  } satisfies WrappedCellLayout;
}

/** Convert a list of spans to fixed-width plain text while preserving logical clipping. */
function spansToPlainText(spans: RenderSpan[], width: number, horizontalOffset = 0) {
  if (width <= 0) {
    return "";
  }

  const visible = sliceTextByWidth(
    sanitizeTerminalSpans(spans)
      .map((span) => span.text)
      .join(""),
    Math.max(0, horizontalOffset),
    width,
  );

  return padTextByWidth(visible.text, Math.max(0, width));
}

/** Flatten styled spans to their visible text content. */
function spansText(spans: RenderSpan[]) {
  return sanitizeTerminalSpans(spans)
    .map((span) => span.text)
    .join("");
}

/** Return one cell's code text without rail, gutter, sign, or line-number decorations. */
function cellCodeText(spans: RenderSpan[], horizontalOffset = 0) {
  return sliceTextByWidth(spansText(spans), Math.max(0, horizontalOffset), Number.MAX_SAFE_INTEGER)
    .text;
}

function buildPlainSplitCellLines(
  cell: SplitLineCell,
  width: number,
  lineNumberDigits: number,
  showLineNumbers: boolean,
  prefixWidth: number,
  theme: AppTheme,
  wrapLines: boolean,
  codeHorizontalOffset = 0,
) {
  if (!wrapLines) {
    const { gutterWidth, contentWidth } = resolveSplitCellGeometry(
      width,
      lineNumberDigits,
      showLineNumbers,
      prefixWidth,
    );
    const gutterText = splitGutterText(cell, lineNumberDigits, showLineNumbers).padEnd(gutterWidth);

    return [
      {
        contentWidth,
        gutterWidth,
        spansText: gutterText + spansToPlainText(cell.spans, contentWidth, codeHorizontalOffset),
      },
    ];
  }

  const layout = buildWrappedSplitCell(
    cell,
    width,
    lineNumberDigits,
    showLineNumbers,
    prefixWidth,
    theme,
  );

  // Mirror the TUI renderer, which does not apply horizontal scrolling to wrapped rows.
  // Keeping the plain-text path aligned avoids visual/clipboard drift.
  return layout.lines.map((line) => ({
    contentWidth: layout.contentWidth,
    gutterWidth: layout.gutterWidth,
    spansText: line.gutterText + spansToPlainText(line.spans, layout.contentWidth),
  }));
}

function buildPlainStackCellLines(
  cell: StackLineCell,
  width: number,
  lineNumberDigits: number,
  showLineNumbers: boolean,
  prefixWidth: number,
  theme: AppTheme,
  wrapLines: boolean,
  codeHorizontalOffset = 0,
) {
  if (!wrapLines) {
    const { gutterWidth, contentWidth } = resolveStackCellGeometry(
      width,
      lineNumberDigits,
      showLineNumbers,
      prefixWidth,
      cell.singleGutter !== undefined,
    );
    const gutterText = stackGutterText(cell, lineNumberDigits, showLineNumbers).padEnd(gutterWidth);

    return [
      {
        contentWidth,
        gutterWidth,
        spansText: gutterText + spansToPlainText(cell.spans, contentWidth, codeHorizontalOffset),
      },
    ];
  }

  const layout = buildWrappedStackCell(
    cell,
    width,
    lineNumberDigits,
    showLineNumbers,
    prefixWidth,
    theme,
  );

  // Mirror the TUI renderer, which does not apply horizontal scrolling to wrapped rows.
  return layout.lines.map((line) => ({
    contentWidth: layout.contentWidth,
    gutterWidth: layout.gutterWidth,
    spansText: line.gutterText + spansToPlainText(line.spans, layout.contentWidth),
  }));
}

/** Render the marker + label that hunk-header and collapsed rows share in plain-text form. */
function renderHeaderRowText(text: string, width: number) {
  const label = fitText(text, Math.max(0, width - 1));
  return marker() + padTextByWidth(label, Math.max(0, width - 1));
}

interface PlannedRowTextOptions {
  width: number;
  lineNumberDigits: number;
  showLineNumbers: boolean;
  showHunkHeaders: boolean;
  wrapLines: boolean;
  codeHorizontalOffset: number;
  theme: AppTheme;
  // When set, split-line rows produce text only for this side. Stack rows ignore the filter.
  side?: "left" | "right";
}

/** Render one or more decorated plain-text lines for one planned row. */
export function renderDecoratedPlannedRowText(
  row: PlannedReviewRow,
  options: PlannedRowTextOptions,
) {
  const {
    width,
    lineNumberDigits,
    showLineNumbers,
    showHunkHeaders,
    wrapLines,
    codeHorizontalOffset,
    theme,
    side,
  } = options;

  if (width <= 0) {
    return [];
  }

  const preparedRow = row.row;

  if (preparedRow.type === "hunk-header") {
    return showHunkHeaders ? [renderHeaderRowText(preparedRow.text, width)] : [];
  }

  if (preparedRow.type === "collapsed") {
    return [renderHeaderRowText(`··· ${preparedRow.text} ···`, width)];
  }

  if (preparedRow.type === "split-line") {
    const leftPrefix = marker();
    const rightPrefix = SPLIT_RIGHT_RAIL;
    const { leftWidth, rightWidth } = resolveSplitPaneWidths(width);
    const rightRenderWidth = rightWidth;

    const leftCell = buildPlainSplitCellLines(
      preparedRow.left,
      leftWidth,
      lineNumberDigits,
      showLineNumbers,
      leftPrefix.length,
      theme,
      wrapLines,
      codeHorizontalOffset,
    );
    const rightCell = buildPlainSplitCellLines(
      preparedRow.right,
      rightRenderWidth,
      lineNumberDigits,
      showLineNumbers,
      rightPrefix.length,
      theme,
      wrapLines,
      codeHorizontalOffset,
    );
    const visualLineCount = Math.max(leftCell.length, rightCell.length);
    const leftGutterWidth = leftCell[0]?.gutterWidth ?? 0;
    const rightGutterWidth = rightCell[0]?.gutterWidth ?? 0;
    const leftPrefixPad = leftPrefix.length;
    const rightPrefixPad = rightPrefix.length;
    const leftContentWidth = resolvePlainContentWidth(leftWidth, leftPrefixPad, leftGutterWidth);
    const rightContentWidth = resolvePlainContentWidth(
      rightRenderWidth,
      rightPrefixPad,
      rightGutterWidth,
    );

    return Array.from({ length: visualLineCount }, (_, index) => {
      const leftLine = leftCell[index] ?? {
        gutterWidth: leftGutterWidth,
        contentWidth: leftContentWidth,
        spansText: " ".repeat(Math.max(0, leftWidth - leftPrefixPad)),
      };
      const rightLine = rightCell[index] ?? {
        gutterWidth: rightGutterWidth,
        contentWidth: rightContentWidth,
        spansText: " ".repeat(Math.max(0, rightRenderWidth - rightPrefixPad)),
      };
      const normalizedLeft = padTextByWidth(`${leftPrefix}${leftLine.spansText}`, leftWidth);
      const normalizedRight = padTextByWidth(
        `${rightPrefix}${rightLine.spansText}`,
        rightRenderWidth,
      );

      if (side === "left") {
        return normalizedLeft;
      }
      if (side === "right") {
        return normalizedRight;
      }

      return `${normalizedLeft}${normalizedRight}`;
    });
  }

  if (preparedRow.type !== "stack-line") {
    return [];
  }

  const contentWidth = width;
  const prefix = marker();
  const cellLines = buildPlainStackCellLines(
    preparedRow.cell,
    contentWidth,
    lineNumberDigits,
    showLineNumbers,
    prefix.length,
    theme,
    wrapLines,
    codeHorizontalOffset,
  );

  return cellLines.map((line) => {
    const visibleLine = `${prefix}${line.spansText}`;
    return padTextByWidth(visibleLine, Math.max(1, contentWidth + prefix.length));
  });
}

/**
 * Render only code content for one planned row, excluding gutters, headers, notes, and filenames.
 *
 * Split context rows (left.text === right.text) are deduplicated to a single line because both
 * sides of an unchanged context row carry identical text and shipping it twice in the clipboard
 * would be noise. If the renderer ever distinguishes left/right context via styling that bleeds
 * into the span text itself, this dedupe should be revisited.
 */
export function renderCodeOnlyPlannedRowText(
  row: PlannedReviewRow,
  options: PlannedRowTextOptions,
) {
  const { width, lineNumberDigits, showLineNumbers, wrapLines, codeHorizontalOffset, theme, side } =
    options;

  if (width <= 0) {
    return [];
  }

  const preparedRow = row.row;
  if (preparedRow.type === "hunk-header" || preparedRow.type === "collapsed") {
    return [];
  }

  if (preparedRow.type === "stack-line") {
    if (!wrapLines) {
      return [cellCodeText(preparedRow.cell.spans, codeHorizontalOffset)].filter(Boolean);
    }

    return buildWrappedStackCell(
      preparedRow.cell,
      width,
      lineNumberDigits,
      showLineNumbers,
      marker().length,
      theme,
    )
      .lines.map((line) => spansText(line.spans))
      .filter(Boolean);
  }

  if (preparedRow.type !== "split-line") {
    return [];
  }

  if (!wrapLines) {
    const leftText =
      preparedRow.left.kind === "empty"
        ? ""
        : cellCodeText(preparedRow.left.spans, codeHorizontalOffset);
    const rightText =
      preparedRow.right.kind === "empty"
        ? ""
        : cellCodeText(preparedRow.right.spans, codeHorizontalOffset);

    if (side === "left") {
      return [leftText].filter(Boolean);
    }
    if (side === "right") {
      return [rightText].filter(Boolean);
    }

    if (leftText && rightText && leftText === rightText) {
      return [leftText];
    }

    return [leftText, rightText].filter(Boolean);
  }

  const { leftWidth, rightWidth } = resolveSplitPaneWidths(width);
  const leftLayout = buildWrappedSplitCell(
    preparedRow.left,
    leftWidth,
    lineNumberDigits,
    showLineNumbers,
    marker().length,
    theme,
  );
  const rightLayout = buildWrappedSplitCell(
    preparedRow.right,
    rightWidth,
    lineNumberDigits,
    showLineNumbers,
    1,
    theme,
  );
  const visualLineCount = Math.max(leftLayout.lines.length, rightLayout.lines.length);
  const lines: string[] = [];

  for (let index = 0; index < visualLineCount; index += 1) {
    const leftText =
      preparedRow.left.kind === "empty" ? "" : spansText(leftLayout.lines[index]?.spans ?? []);
    const rightText =
      preparedRow.right.kind === "empty" ? "" : spansText(rightLayout.lines[index]?.spans ?? []);

    if (side === "left") {
      if (leftText) {
        lines.push(leftText);
      }
      continue;
    }
    if (side === "right") {
      if (rightText) {
        lines.push(rightText);
      }
      continue;
    }

    if (leftText && rightText && leftText === rightText) {
      lines.push(leftText);
    } else {
      if (leftText) {
        lines.push(leftText);
      }
      if (rightText) {
        lines.push(rightText);
      }
    }
  }

  return lines;
}

/** STAGE: the pane width and rail width the split render path reserves for one
 *  side — the two numbers the code-offset mapping must reproduce exactly. */
function splitPaneMetrics(width: number, side: "left" | "right") {
  const { leftWidth, rightWidth } = resolveSplitPaneWidths(width);
  return side === "left"
    ? { paneWidth: leftWidth, prefixWidth: marker().length }
    : { paneWidth: rightWidth, prefixWidth: SPLIT_RIGHT_RAIL.length };
}

// STAGE: map a painted cell position inside one diff row to an offset in that
// row's code-only text (the mouse selection's clean re-render, and the
// code-nav click). `subRow` is the visual line within a wrapped row; both the
// gutter math and the wrap layout come from the exact functions the renderer
// paints with, so the mapping cannot drift from what is on screen. A position
// inside the rail/gutter clamps to code column 0.
//
// `rowColumn` is relative to the addressed PANE's left edge. For a stack row
// the pane IS the row; for a split row the caller must subtract the left
// pane's width before asking about the right one, so a negative value means
// the click landed in the OTHER column and resolves to nothing rather than to
// this column's first character. `side` picks the split column and is ignored
// by stack rows (one cell, one line); a split row addressed WITHOUT a side
// returns null — that caller has no column model, which is the pre-existing
// behaviour for every non-stack row.
export function rowCodeOffsetAt(
  row: PlannedReviewRow,
  options: PlannedRowTextOptions,
  subRow: number,
  rowColumn: number,
  side?: "left" | "right",
): number | null {
  const preparedRow = row.row;
  if (options.width <= 0) {
    return null;
  }
  if (preparedRow.type === "split-line") {
    if (side === undefined || rowColumn < 0) {
      return null;
    }
    const cell = side === "left" ? preparedRow.left : preparedRow.right;
    if (cell.kind === "empty") {
      return null; // a filler holds no code to address
    }
    const { paneWidth, prefixWidth } = splitPaneMetrics(options.width, side);
    const { gutterWidth } = resolveSplitCellGeometry(
      paneWidth,
      options.lineNumberDigits,
      options.showLineNumbers,
      prefixWidth,
    );
    const codeColumn = Math.max(0, rowColumn - prefixWidth - gutterWidth);
    if (!options.wrapLines) {
      return sliceTextByWidth(spansText(cell.spans), 0, codeColumn).text.length;
    }
    const lines = buildWrappedSplitCell(
      cell,
      paneWidth,
      options.lineNumberDigits,
      options.showLineNumbers,
      prefixWidth,
      options.theme,
    ).lines;
    return wrappedCodeOffsetAt(lines, subRow, codeColumn);
  }
  if (preparedRow.type !== "stack-line") {
    return null;
  }
  const prefixWidth = marker().length;
  const { gutterWidth } = resolveStackCellGeometry(
    options.width,
    options.lineNumberDigits,
    options.showLineNumbers,
    prefixWidth,
    preparedRow.cell.singleGutter !== undefined,
  );
  const codeColumn = Math.max(0, rowColumn - prefixWidth - gutterWidth);
  if (!options.wrapLines) {
    const text = spansText(preparedRow.cell.spans);
    return sliceTextByWidth(text, 0, codeColumn).text.length;
  }
  const layout = buildWrappedStackCell(
    preparedRow.cell,
    options.width,
    options.lineNumberDigits,
    options.showLineNumbers,
    prefixWidth,
    options.theme,
  );
  return wrappedCodeOffsetAt(layout.lines, subRow, codeColumn);
}

/** STAGE: the offset of a code column on one visual line of a WRAPPED cell —
 *  the preceding sub-rows' text counts toward it, because the code-only text
 *  the offset indexes is the whole logical line. A split row is as tall as its
 *  taller column, so a subRow past this cell's own wrap height clamps. */
function wrappedCodeOffsetAt(
  lines: { spans: RenderSpan[] }[],
  subRow: number,
  codeColumn: number,
): number {
  const clampedSubRow = Math.max(0, Math.min(subRow, lines.length - 1));
  let offset = 0;
  for (let index = 0; index < clampedSubRow; index += 1) {
    offset += spansText(lines[index]?.spans ?? []).length;
  }
  const lineText = spansText(lines[clampedSubRow]?.spans ?? []);
  return offset + sliceTextByWidth(lineText, 0, codeColumn).text.length;
}

/** Resolve the code content width after fixed rail and gutter columns. */
function resolvePlainContentWidth(totalWidth: number, prefixWidth: number, gutterWidth: number) {
  return Math.max(0, totalWidth - prefixWidth - gutterWidth);
}

/** Render one split-view cell as prefix + gutter + content spans. */
// overrideBg added — a column-scoped select range repaints ONE pane's gutter +
// content backgrounds (mirrors renderStackCell, which repaints the whole row)
function renderSplitCell(
  cell: SplitLineCell,
  width: number,
  lineNumberDigits: number,
  showLineNumbers: boolean,
  theme: AppTheme,
  keyPrefix: string,
  contentOffset = 0,
  prefix?: {
    text: string;
    fg: string;
    bg: string;
  },
  overrideBg?: string,
) {
  const palette = splitCellPalette(cell.kind, theme, cell.moveKind);
  const prefixWidth = prefix?.text.length ?? 0;
  const { gutterWidth, contentWidth } = resolveSplitCellGeometry(
    width,
    lineNumberDigits,
    showLineNumbers,
    prefixWidth,
  );
  const gutterText = splitGutterText(cell, lineNumberDigits, showLineNumbers).padEnd(gutterWidth);

  return (
    <>
      {prefix ? (
        <span key={`${keyPrefix}:prefix`} fg={prefix.fg} bg={prefix.bg}>
          {prefix.text}
        </span>
      ) : null}
      <span
        key={`${keyPrefix}:gutter`}
        fg={palette.numberColor}
        bg={overrideBg ?? palette.gutterBg}
      >
        {gutterText}
      </span>
      {renderInlineSpans(
        cell.spans,
        contentWidth,
        theme.syntaxColors.default,
        palette.contentBg,
        `${keyPrefix}:content`,
        contentOffset,
        overrideBg,
      )}
    </>
  );
}

/** Render one stack-view cell as prefix + combined gutter + content spans. */
// overrideBg added — staging range highlight repaints gutter + content backgrounds
function renderStackCell(
  cell: StackLineCell,
  width: number,
  lineNumberDigits: number,
  showLineNumbers: boolean,
  theme: AppTheme,
  keyPrefix: string,
  contentOffset = 0,
  prefix?: {
    text: string;
    fg: string;
    bg: string;
  },
  overrideBg?: string,
) {
  const palette = stackCellPalette(cell.kind, theme, cell.moveKind, cell.hint);
  const prefixWidth = prefix?.text.length ?? 0;
  const { gutterWidth, contentWidth } = resolveStackCellGeometry(
    width,
    lineNumberDigits,
    showLineNumbers,
    prefixWidth,
    cell.singleGutter !== undefined,
  );

  return (
    <>
      {prefix ? (
        <span key={`${keyPrefix}:prefix`} fg={prefix.fg} bg={prefix.bg}>
          {prefix.text}
        </span>
      ) : null}
      {(() => {
        // the sign gets palette.signColor — drawn in one numberColor
        // span it silently loses its color, and for hint cells (plain
        // backgrounds) the sign color is the entire signal.
        const gutterText = stackGutterText(cell, lineNumberDigits, showLineNumbers).padEnd(
          gutterWidth,
        );
        const signIndex = stackGutterSignIndex(cell, lineNumberDigits, showLineNumbers);
        return (
          <>
            <span
              key={`${keyPrefix}:gutter`}
              fg={palette.numberColor}
              bg={overrideBg ?? palette.gutterBg}
            >
              {gutterText.slice(0, signIndex)}
            </span>
            <span
              key={`${keyPrefix}:gutter-sign`}
              fg={palette.signColor}
              bg={overrideBg ?? palette.gutterBg}
            >
              {gutterText.slice(signIndex)}
            </span>
          </>
        );
      })()}
      {renderInlineSpans(
        cell.spans,
        contentWidth,
        theme.syntaxColors.default,
        palette.contentBg,
        `${keyPrefix}:content`,
        contentOffset,
        overrideBg,
      )}
    </>
  );
}

/** Render one already-wrapped split cell line with its persistent rail/separator prefix. */
// overrideBg added — a column-scoped select range covers wrapped continuation
// lines too (mirrors renderWrappedStackCellLine)
function renderWrappedSplitCellLine(
  line: WrappedCellLine,
  palette: ReturnType<typeof splitCellPalette>,
  contentWidth: number,
  theme: AppTheme,
  keyPrefix: string,
  prefix: {
    text: string;
    fg: string;
    bg: string;
  },
  overrideBg?: string,
) {
  return (
    <>
      <span key={`${keyPrefix}:prefix`} fg={prefix.fg} bg={prefix.bg}>
        {prefix.text}
      </span>
      <span
        key={`${keyPrefix}:gutter`}
        fg={palette.numberColor}
        bg={overrideBg ?? palette.gutterBg}
      >
        {line.gutterText}
      </span>
      {renderInlineSpans(
        line.spans,
        contentWidth,
        theme.syntaxColors.default,
        palette.contentBg,
        `${keyPrefix}:content`,
        0,
        overrideBg,
      )}
    </>
  );
}

/** Render one already-wrapped stack cell line with its persistent rail prefix. */
// overrideBg added — staging range highlight covers wrapped continuation lines too
function renderWrappedStackCellLine(
  line: WrappedCellLine,
  palette: ReturnType<typeof stackCellPalette>,
  contentWidth: number,
  theme: AppTheme,
  keyPrefix: string,
  prefix: {
    text: string;
    fg: string;
    bg: string;
  },
  // sign position for signColor (see renderStackCell).
  signIndex: number,
  overrideBg?: string,
) {
  return (
    <>
      <span key={`${keyPrefix}:prefix`} fg={prefix.fg} bg={prefix.bg}>
        {prefix.text}
      </span>
      <span
        key={`${keyPrefix}:gutter`}
        fg={palette.numberColor}
        bg={overrideBg ?? palette.gutterBg}
      >
        {line.gutterText.slice(0, signIndex)}
      </span>
      <span
        key={`${keyPrefix}:gutter-sign`}
        fg={palette.signColor}
        bg={overrideBg ?? palette.gutterBg}
      >
        {line.gutterText.slice(signIndex)}
      </span>
      {renderInlineSpans(
        line.spans,
        contentWidth,
        theme.syntaxColors.default,
        palette.contentBg,
        `${keyPrefix}:content`,
        0,
        overrideBg,
      )}
    </>
  );
}

/** Explain why a file still appears in the review stream even when it has no textual hunks. */
export function diffMessage(file: DiffFile) {
  if (file.isUnparseable) {
    return "Could not parse this file's diff.";
  }

  if (file.metadata.type === "rename-pure") {
    return "No textual hunks. This change only renames the file.";
  }

  if (file.isBinary) {
    return "Binary file skipped";
  }

  if (file.isTooLarge) {
    return "File too large to render automatically.";
  }

  if (file.metadata.type === "new") {
    return "No textual hunks. The file is marked as new.";
  }

  if (file.metadata.type === "deleted") {
    return "No textual hunks. The file is marked as deleted.";
  }

  return "No textual hunks to render for this file.";
}

/** Build the rendered label text for one collapsed gap row. */
function collapsedRowLabel(text: string, expandable: boolean) {
  if (!expandable) {
    return `··· ${text} ···`;
  }

  // The leading chevron hints that the row is interactive on terminals that
  // render Unicode glyphs. The label still reads naturally on plain VT100.
  return `▾ ${text}`;
}

/** Render collapsed and hunk-header rows. */
// lineCursorColor/lineRangeBg added — the staging cursor can sit on hunk headers
function renderHeaderRow(
  row: Extract<DiffRow, { type: "collapsed" | "hunk-header" }>,
  width: number,
  theme: AppTheme,
  selected: boolean,
  anchorId?: string,
  onHoverRow?: (rowKey: string) => void,
  onToggleGap?: (gapKey: string) => void,
  lineCursorColor?: string,
  lineRangeBg?: string,
) {
  const collapsedExpandable = row.type === "collapsed" && Boolean(onToggleGap);
  const labelText =
    row.type === "collapsed" ? collapsedRowLabel(row.text, collapsedExpandable) : row.text;
  const label = fitText(labelText, Math.max(0, width - 1));
  const handleCollapsedClick =
    row.type === "collapsed" && onToggleGap
      ? () => onToggleGap(gapKey(row.position, row.hunkIndex))
      : undefined;
  // staging range highlight replaces the header surface color
  const rowBg = lineRangeBg ?? theme.panelAlt;
  // staging cursor rail wins over the selected/dimmed rail states
  const railColor =
    lineCursorColor ??
    (selected ? neutralRailColor(theme) : dimRailColor(neutralRailColor(theme), theme));

  return (
    <box
      key={row.key}
      id={anchorId}
      style={{
        width,
        height: 1,
        backgroundColor: rowBg,
      }}
      onMouseMove={() => onHoverRow?.(row.key)}
      onMouseOver={() => onHoverRow?.(row.key)}
      onMouseUp={handleCollapsedClick}
    >
      <text>
        <span fg={railColor} bg={rowBg}>
          {marker()}
        </span>
        <span fg={row.type === "collapsed" ? theme.muted : theme.badgeNeutral} bg={rowBg}>
          {label}
        </span>
      </text>
    </box>
  );
}

/** Measure how many terminal rows one rendered diff row occupies. */
export function measureRenderedRowHeight(
  row: DiffRow,
  width: number,
  lineNumberDigits: number,
  showLineNumbers: boolean,
  showHunkHeaders: boolean,
  wrapLines: boolean,
  theme: AppTheme,
) {
  if (row.type === "hunk-header") {
    return showHunkHeaders ? 1 : 0;
  }

  if (row.type === "collapsed") {
    return 1;
  }

  // STAGE: an inline review card. BEFORE the per-type `!wrapLines → 1`
  // short-circuits below: a comment is prose, not code, and clipping it to one
  // row would hide it. noteCardLines is the single source — renderRow maps the
  // same array 1:1, so the two can never disagree.
  if (row.type === "note") {
    // A composer sizes to its TEXTAREA rows plus the footer; a saved card to
    // its wrapped lines. Both share the function the renderer uses.
    return row.draft
      ? noteCardDraftRows(row.body, width, row.layout) + NOTE_CARD_DRAFT_CHROME
      : noteCardLines(row.label, row.body, width, row.layout).length;
  }

  if (row.type === "split-line") {
    if (!wrapLines) {
      return 1;
    }

    const markerWidth = 1;
    const { leftWidth, rightWidth } = resolveSplitPaneWidths(width);
    const leftLayout = buildWrappedSplitCell(
      row.left,
      leftWidth,
      lineNumberDigits,
      showLineNumbers,
      markerWidth,
      theme,
    );
    const rightLayout = buildWrappedSplitCell(
      row.right,
      rightWidth,
      lineNumberDigits,
      showLineNumbers,
      markerWidth,
      theme,
    );

    return Math.max(leftLayout.lines.length, rightLayout.lines.length);
  }

  if (row.type !== "stack-line") {
    return 1;
  }

  if (!wrapLines) {
    return 1;
  }

  const layout = buildWrappedStackCell(
    row.cell,
    width,
    lineNumberDigits,
    showLineNumbers,
    marker().length,
    theme,
  );
  return layout.lines.length;
}

/** Render one diff row. */
// lineCursorColor/lineRangeBg added for the cursor + range paint. Without
// cursorSide they cover the whole row (the staging cursor's stack + header
// rows); with it they are scoped to ONE split column.
function renderRow(
  row: DiffRow,
  width: number,
  lineNumberDigits: number,
  showLineNumbers: boolean,
  showHunkHeaders: boolean,
  wrapLines: boolean,
  codeHorizontalOffset: number,
  theme: AppTheme,
  selected: boolean,
  anchorId?: string,
  onHoverRow?: (rowKey: string) => void,
  onToggleGap?: (gapKey: string) => void,
  lineCursorColor?: string,
  lineRangeBg?: string,
  // STAGE: which split column the cursor addresses; undefined means the
  // caller has no column model and the paint covers the row.
  cursorSide?: "left" | "right",
  // STAGE: present only while THIS row is the composing card.
  draft?: NoteDraftHandlers,
) {
  let baseRow: ReactNode;

  if (row.type === "note") {
    // STAGE: an inline review card — a gutter rail, no box. One <box> per
    // wrapped line, mapped 1:1 off noteCardLines (the measurer counts the same
    // array). codeHorizontalOffset is deliberately ignored: h/l scroll CODE,
    // and the card is not code.
    // Same inputs in, so the same placement the measurer wrapped against.
    const lines = noteCardLines(row.label, row.body, width, row.layout);
    const { left, prefix, textWidth } = noteCardLayout(width, row.layout);
    if (row.draft && draft) {
      return (
        <NoteDraftCard
          row={row}
          draft={draft}
          place={{ left, prefix, textWidth }}
          width={width}
          theme={theme}
        />
      );
    }
    // STAGE: a column-scoped range never bands a card. The band is full width
    // (the left pad span below included) while a split card docks under the
    // right pane, so painting it would stripe both columns over content that
    // is not code — and the band exists to show selected code.
    const cardRangeBg = cursorSide === undefined ? lineRangeBg : undefined;
    const rowBg = cardRangeBg ?? theme.noteBackground;
    // The card's own tint covers the CARD, not the row: a docked card that
    // painted full width would read as a band across both panes rather than a
    // note over the side it is about. A select range crossing the card is the
    // exception — that highlight belongs to the whole row, so it stays on the
    // box (lineRangeBg is only set when the range covers this row).
    baseRow = (
      <box id={anchorId} style={{ width: "100%", flexDirection: "column" }}>
        {lines.map((line, index) => (
          <box
            key={`${row.key}:card:${index}`}
            style={{ width: "100%", height: 1, backgroundColor: cardRangeBg }}
            onMouseMove={() => onHoverRow?.(row.key)}
          >
            <text>
              {left > 0 ? <span bg={cardRangeBg}>{" ".repeat(left)}</span> : null}
              <span fg={lineCursorColor ?? theme.noteBorder} bg={rowBg}>
                {prefix}
              </span>
              <span fg={theme.muted} bg={rowBg}>
                {padTextByWidth(line, Math.max(0, textWidth))}
              </span>
            </text>
          </box>
        ))}
      </box>
    );
  } else if (row.type === "collapsed") {
    baseRow = renderHeaderRow(
      row,
      width,
      theme,
      selected,
      anchorId,
      onHoverRow,
      onToggleGap,
      lineCursorColor,
      lineRangeBg,
    );
  } else if (row.type === "hunk-header") {
    baseRow = showHunkHeaders
      ? renderHeaderRow(
          row,
          width,
          theme,
          selected,
          anchorId,
          onHoverRow,
          undefined,
          lineCursorColor,
          lineRangeBg,
        )
      : null;
  } else if (row.type === "split-line") {
    const { leftWidth, rightWidth } = resolveSplitPaneWidths(width);
    // STAGE: the cursor addresses ONE column, so its rail and range band land
    // on that column alone. Both are undefined without a cursorSide — a caller
    // with no column model (the staging editor, the resolve lens) never paints
    // a split row, which is the pre-existing behavior.
    const leftCursorColor = cursorSide === "left" ? lineCursorColor : undefined;
    const rightCursorColor = cursorSide === "right" ? lineCursorColor : undefined;
    // The band paints through an `empty` filler so a range crossing a deletion
    // block reads as one continuous selection rather than a dashed one.
    const leftRangeBg = cursorSide === "left" ? lineRangeBg : undefined;
    const rightRangeBg = cursorSide === "right" ? lineRangeBg : undefined;
    const leftPrefix = {
      text: marker(),
      // STAGE: the old side wears the note colour too, so a commented span
      // reads as one band across the pane rather than a mark on one column.
      fg:
        leftCursorColor ??
        (row.commented === true
          ? theme.noteBorder
          : splitLeftRailColor(row.left.kind, theme, selected)),
      bg: leftRangeBg ?? theme.panel,
    };
    const rightPrefix = {
      text: SPLIT_RIGHT_RAIL,
      // STAGE: a commented row wears the note colour on its rail, so a card's
      // range is visible on the code instead of only stated in its header.
      fg:
        rightCursorColor ??
        (row.commented === true
          ? theme.noteBorder
          : splitRightRailColor(row.right.kind, theme, selected)),
      bg: rightRangeBg ?? theme.panel,
    };

    if (!wrapLines) {
      baseRow = (
        <box
          id={anchorId}
          style={{ width: "100%", height: 1, flexDirection: "row" }}
          onMouseMove={() => onHoverRow?.(row.key)}
        >
          <box style={{ width: "100%", height: 1 }}>
            <text>
              {renderSplitCell(
                row.left,
                leftWidth,
                lineNumberDigits,
                showLineNumbers,
                theme,
                `${row.key}:left`,
                codeHorizontalOffset,
                leftPrefix,
                leftRangeBg,
              )}
              {renderSplitCell(
                row.right,
                rightWidth,
                lineNumberDigits,
                showLineNumbers,
                theme,
                `${row.key}:right`,
                codeHorizontalOffset,
                rightPrefix,
                rightRangeBg,
              )}
            </text>
          </box>
        </box>
      );
    } else {
      const leftLayout = buildWrappedSplitCell(
        row.left,
        leftWidth,
        lineNumberDigits,
        showLineNumbers,
        leftPrefix.text.length,
        theme,
      );
      const rightLayout = buildWrappedSplitCell(
        row.right,
        rightWidth,
        lineNumberDigits,
        showLineNumbers,
        rightPrefix.text.length,
        theme,
      );
      const leftContentWidth = Math.max(
        0,
        leftWidth - leftPrefix.text.length - leftLayout.gutterWidth,
      );
      const rightContentWidth = Math.max(
        0,
        rightWidth - rightPrefix.text.length - rightLayout.gutterWidth,
      );
      const visualLineCount = Math.max(leftLayout.lines.length, rightLayout.lines.length);

      baseRow = (
        <box id={anchorId} style={{ width: "100%", flexDirection: "column" }}>
          {Array.from({ length: visualLineCount }, (_, index) => {
            const leftLine = leftLayout.lines[index] ?? {
              gutterText: " ".repeat(leftLayout.gutterWidth),
              spans: [],
            };
            const rightLine = rightLayout.lines[index] ?? {
              gutterText: " ".repeat(rightLayout.gutterWidth),
              spans: [],
            };

            return (
              <box
                key={`${row.key}:wrap:${index}`}
                style={{ width: "100%", height: 1, flexDirection: "row" }}
                onMouseMove={() => onHoverRow?.(row.key)}
              >
                <box style={{ width: "100%", height: 1 }}>
                  <text>
                    {renderWrappedSplitCellLine(
                      leftLine,
                      leftLayout.palette,
                      leftContentWidth,
                      theme,
                      `${row.key}:left:${index}`,
                      leftPrefix,
                      // cursor rail + range bg span the column's full wrapped height
                      leftRangeBg,
                    )}
                    {renderWrappedSplitCellLine(
                      rightLine,
                      rightLayout.palette,
                      rightContentWidth,
                      theme,
                      `${row.key}:right:${index}`,
                      rightPrefix,
                      rightRangeBg,
                    )}
                  </text>
                </box>
              </box>
            );
          })}
        </box>
      );
    }
  } else if (row.type === "stack-line") {
    const contentWidth = width;
    // staging cursor rail overrides the kind rail color; range bg repaints the rail cell too
    const prefix = {
      text: marker(),
      // STAGE: see the split branch — the note colour marks a commented row.
      fg:
        lineCursorColor ??
        (row.commented === true
          ? theme.noteBorder
          : stackRailColor(row.cell.kind, theme, selected)),
      bg: lineRangeBg ?? theme.panel,
    };

    if (!wrapLines) {
      baseRow = (
        <box
          id={anchorId}
          style={{ width: "100%", height: 1, flexDirection: "row" }}
          onMouseMove={() => onHoverRow?.(row.key)}
        >
          <box style={{ width: "100%", height: 1 }}>
            <text>
              {renderStackCell(
                row.cell,
                contentWidth,
                lineNumberDigits,
                showLineNumbers,
                theme,
                `${row.key}:stack`,
                codeHorizontalOffset,
                prefix,
                lineRangeBg,
              )}
            </text>
          </box>
        </box>
      );
    } else {
      const layout = buildWrappedStackCell(
        row.cell,
        contentWidth,
        lineNumberDigits,
        showLineNumbers,
        prefix.text.length,
        theme,
      );
      const wrappedContentWidth = Math.max(
        0,
        contentWidth - prefix.text.length - layout.gutterWidth,
      );

      baseRow = (
        <box id={anchorId} style={{ width: "100%", flexDirection: "column" }}>
          {layout.lines.map((line, index) => (
            <box
              key={`${row.key}:wrap:${index}`}
              style={{ width: "100%", height: 1, flexDirection: "row" }}
              onMouseMove={() => onHoverRow?.(row.key)}
            >
              <box style={{ width: "100%", height: 1 }}>
                <text>
                  {renderWrappedStackCellLine(
                    line,
                    layout.palette,
                    wrappedContentWidth,
                    theme,
                    `${row.key}:stack:${index}`,
                    prefix,
                    layout.signIndex ?? 0,
                    // cursor rail + range bg span the row's full wrapped height
                    lineRangeBg,
                  )}
                </text>
              </box>
            </box>
          ))}
        </box>
      );
    }
  } else {
    baseRow = (
      <box style={{ width: "100%", height: 1 }}>
        <text fg={theme.muted}>Unsupported row.</text>
      </box>
    );
  }

  return baseRow;
}

// lineCursorColor/lineRangeBg/cursorSide added — per-row cursor rail and range
// background, optionally scoped to one split column
export interface DiffRowViewProps {
  row: DiffRow;
  width: number;
  lineNumberDigits: number;
  showLineNumbers: boolean;
  showHunkHeaders: boolean;
  wrapLines: boolean;
  codeHorizontalOffset: number;
  theme: AppTheme;
  selected: boolean;
  anchorId?: string;
  onHoverRow?: (rowKey: string) => void;
  onToggleGap?: (gapKey: string) => void;
  /** when set, this row is the cursor row — the leading rail cell is painted
   *  in this color across the row's full (possibly wrapped) height. Scoped to one
   *  column when cursorSide is set. */
  lineCursorColor?: string;
  /** when set, overrides the row's background — all cells including the line-number
   *  gutter and wrapped continuation lines. Scoped to one column when cursorSide is
   *  set, where a `note` row is excluded (its band would stripe both panes). */
  lineRangeBg?: string;
  /** STAGE: which SPLIT column lineCursorColor/lineRangeBg address. Undefined
   *  means the caller has no column model, and the paint covers the whole row —
   *  the staging editor and the resolve lens both mount this component that way,
   *  and both render stack rows only. */
  cursorSide?: "left" | "right";
  /** STAGE: set only on the review card being COMPOSED, turning it into a
   *  focused textarea. Must be identity-stable (see the comparator). */
  draft?: NoteDraftHandlers;
}

/**
 * Render one diff row, memoized to avoid unnecessary rerenders.
 *
 * The comparator checks every handler by reference, so callers (PierreDiffView) must pass
 * identity-stable callbacks — e.g. one shared onHoverRow that receives the row key — or the memo
 * silently degrades to re-rendering every visible row per parent render.
 */
export const DiffRowView = memo(
  function DiffRowViewComponent({
    row,
    width,
    lineNumberDigits,
    showLineNumbers,
    showHunkHeaders,
    wrapLines,
    codeHorizontalOffset,
    theme,
    selected,
    anchorId,
    onHoverRow,
    onToggleGap,
    lineCursorColor,
    lineRangeBg,
    cursorSide,
    draft,
  }: DiffRowViewProps) {
    return renderRow(
      row,
      width,
      lineNumberDigits,
      showLineNumbers,
      showHunkHeaders,
      wrapLines,
      codeHorizontalOffset,
      theme,
      selected,
      anchorId,
      onHoverRow,
      onToggleGap,
      lineCursorColor,
      lineRangeBg,
      cursorSide,
      draft,
    );
  },
  (previous, next) => {
    return (
      previous.row === next.row &&
      previous.width === next.width &&
      previous.lineNumberDigits === next.lineNumberDigits &&
      previous.showLineNumbers === next.showLineNumbers &&
      previous.showHunkHeaders === next.showHunkHeaders &&
      previous.wrapLines === next.wrapLines &&
      previous.codeHorizontalOffset === next.codeHorizontalOffset &&
      previous.theme === next.theme &&
      previous.selected === next.selected &&
      previous.anchorId === next.anchorId &&
      previous.onHoverRow === next.onHoverRow &&
      previous.onToggleGap === next.onToggleGap &&
      // STAGE: the composing card's handlers — identity-stable per the
      // comparator's contract above, so this never forces a re-render on its own.
      previous.draft === next.draft &&
      previous.lineCursorColor === next.lineCursorColor &&
      previous.lineRangeBg === next.lineRangeBg &&
      previous.cursorSide === next.cursorSide
    );
  },
);
