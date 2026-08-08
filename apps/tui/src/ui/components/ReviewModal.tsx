import { Fragment, memo, useEffect, useMemo, useState } from "react";
import { groupReviewComments, type ReviewComment } from "../lib/reviewText";
import { fitText, measureTextWidth, padText } from "../../lib/text";
import { bindingHints, type KeyHint } from "../keys";
import { ModalFrame, modalTextWidth } from "./Modals";
import { resolveDiffTheme, type StageTheme } from "../theme";
import {
  flattenHighlightedLine,
  loadHighlightedSourceLines,
  type RenderSpan,
} from "../../hunkdiff/ui/diff/pierre";
import { languageForPath } from "../../core/diffs";
import { diffRailMarker, stackRailColor } from "../../hunkdiff/ui/diff/rowStyle";
import type { DiffFile } from "../../hunkdiff/core/types";

/** The strip along the bottom, in display order. Derived from the live table
 *  rather than written out: `contextChain` has no `review` branch (the modal
 *  gate dispatches it), so the app footer never advertises these keys and this
 *  strip is the only place they are shown. bindingHints drops any the table
 *  cannot serve — a config `<disabled>`, or review.send with no agent host. */
const HINT_IDS = [
  "review.pick",
  "review.copy",
  "review.send",
  "review.edit",
  "review.delete",
  "review.back",
];

/** Wrap prose to `width`, breaking on spaces where one fits. A comment is the
 *  payload of this list, so it wraps rather than truncating — losing the end of
 *  a review note is the one thing the index must not do. */
function wrapComment(text: string, width: number): string[] {
  if (width <= 0) return [text];
  const out: string[] = [];
  for (const paragraph of text.split("\n")) {
    let rest = paragraph;
    if (rest === "") {
      out.push("");
      continue;
    }
    while (measureTextWidth(rest) > width) {
      let cut = rest.lastIndexOf(" ", width);
      if (cut <= 0) cut = width;
      out.push(rest.slice(0, cut));
      rest = rest.slice(cut).replace(/^ +/, "");
    }
    out.push(rest);
  }
  return out;
}

/** A blank row after each comment's block, so neighbouring comments read as
 *  separate things rather than one run of text. */
const GROUP_PAD_ROWS = 1;

/** CONTENT rows the frame spends on fixed chrome: the title and the two blanks
 *  around the hint strip. The strip's own rows are added per render — it wraps
 *  (see wrapHints). ModalFrame's padding rows are its own business. */
const FRAME_CHROME_ROWS = 3;

/** The `· ` between two hints, plus the space that precedes it. */
const HINT_SEPARATOR_W = 3;

/**
 * Split the hint strip across as many lines as the modal's width needs. The
 * strip is DERIVED from the live table, so its length moves with availability
 * and config overrides and cannot be sized by eye at authoring time — the full
 * six hints already outrun a 76-cell frame.
 */
function wrapHints(hints: readonly KeyHint[], width: number): KeyHint[][] {
  const lines: KeyHint[][] = [];
  let used = 0;
  for (const hint of hints) {
    const cells = measureTextWidth(`${hint.keys} ${hint.label}`);
    const line = lines[lines.length - 1];
    if (line === undefined || used + HINT_SEPARATOR_W + cells > width) {
      lines.push([hint]);
      used = cells;
    } else {
      line.push(hint);
      used += HINT_SEPARATOR_W + cells;
    }
  }
  return lines;
}

type ReviewRow =
  | { kind: "header"; key: string; path: string; count: number }
  | { kind: "comment"; key: string; text: string; index: number }
  | {
      kind: "anchor";
      key: string;
      line: number;
      sign: string;
      code: string;
      commentId: number;
      at: number;
    }
  | { kind: "pad"; key: string };

/** Keep the cursor's row centred, the SettingsModal windowing rule. */
function windowStart(cursor: number, listHeight: number, rowCount: number) {
  return Math.max(0, Math.min(cursor - (listHeight >> 1), rowCount - listHeight));
}

/**
 * The review list as a modal (`#`). A modal rather than a main-pane mask
 * because the cards now render in the diff itself: the list's job shrank to an
 * index you dip into — jump, edit, delete, copy — so it should not displace the
 * diff you are reading.
 *
 * Cursor-windowed like SettingsModal rather than free-scrolling like the help
 * reference: j/k move a SELECTION here, so the window has to follow it.
 */
function ReviewModalComponent({
  comments,
  cursor,
  terminalHeight,
  terminalWidth,
  theme,
  onCancel,
}: {
  /** Append order; grouped for display here, and `cursor` indexes that order. */
  comments: readonly ReviewComment[];
  cursor: number;
  terminalHeight: number;
  terminalWidth: number;
  theme: StageTheme;
  onCancel: () => void;
}) {
  const textWidth = modalTextWidth(76, terminalWidth);
  // Highlighted anchor lines, per comment. Async and best-effort: until it
  // lands (or if the language is unknown) the rows paint plain, exactly as
  // they did before — the list must never wait on a highlighter to be usable.
  const [spansByComment, setSpansByComment] = useState<Map<number, RenderSpan[][]>>(new Map());
  const diffTheme = useMemo(() => resolveDiffTheme(theme.id, false), [theme.id]);
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const next = new Map<number, RenderSpan[][]>();
      for (const comment of comments) {
        if (comment.anchor.length === 0) continue;
        try {
          const highlighted = await loadHighlightedSourceLines({
            file: {
              id: comment.fileId,
              path: comment.path,
              language: languageForPath(comment.path),
            } as DiffFile,
            text: comment.anchor.map((entry) => entry.code).join("\n"),
            theme: diffTheme,
          });
          next.set(
            comment.id,
            highlighted.lines.map((line) =>
              flattenHighlightedLine(line, diffTheme, diffTheme.contextContentBg),
            ),
          );
        } catch {
          // Unknown language or a highlighter failure: plain text is the fallback.
        }
      }
      if (!cancelled) setSpansByComment(next);
    })();
    return () => {
      cancelled = true;
    };
  }, [comments, diffTheme]);
  const hintRows = wrapHints(bindingHints(HINT_IDS), textWidth);
  const { rows, rowForComment, gutterWidth } = useMemo(() => {
    const built: ReviewRow[] = [];
    const rowForComment: number[] = [];
    let gutter = 1;
    let index = 0;
    for (const group of groupReviewComments(comments)) {
      built.push({
        kind: "header",
        key: `h:${group.path}`,
        path: group.path,
        count: group.comments.length,
      });
      for (const comment of group.comments) {
        for (const entry of comment.anchor) {
          gutter = Math.max(gutter, measureTextWidth(String(entry.line)));
        }
        // The code it is about, THEN the note — the order the inline card in the
        // diff already reads in, and the order a reviewer thinks in.
        comment.anchor.forEach((entry, at) => {
          built.push({
            kind: "anchor",
            key: `a:${comment.id}:${entry.line}`,
            line: entry.line,
            sign: entry.sign,
            code: entry.code,
            commentId: comment.id,
            at,
          });
        });
        rowForComment[index] = built.length;
        wrapComment(comment.body, textWidth).forEach((text, at) => {
          built.push({ kind: "comment", key: `c:${comment.id}:${at}`, text, index });
        });
        for (let pad = 0; pad < GROUP_PAD_ROWS; pad += 1) {
          built.push({ kind: "pad", key: `p:${comment.id}:${pad}` });
        }
        index += 1;
      }
    }
    return { rows: built, rowForComment, gutterWidth: gutter };
  }, [comments, textWidth]);

  // The frame grows to the content and modalGeometry clamps it; the window
  // below then fits whatever survived that clamp, so a long review scrolls
  // instead of silently losing its tail off the bottom.
  const chromeRows = FRAME_CHROME_ROWS + hintRows.length;
  const wanted = rows.length + chromeRows;
  // Grow to the content, capped by the terminal — showing every anchor line
  // makes a long review tall on its own, and forcing full height on a short
  // one only strands the hint strip in a field of empty rows.
  const contentHeight = Math.min(wanted, Math.max(6, terminalHeight - 6));
  const listHeight = Math.max(1, contentHeight - chromeRows);
  const start = windowStart(rowForComment[cursor] ?? 0, listHeight, rows.length);
  const visible = rows.slice(start, start + listHeight);

  return (
    <ModalFrame
      width={76}
      contentHeight={contentHeight}
      terminalHeight={terminalHeight}
      terminalWidth={terminalWidth}
      theme={theme}
      onDismiss={onCancel}
    >
      <text fg={theme.accent}>
        {padText(
          `review comments (${comments.length})${rows.length > listHeight ? "  ↕" : ""}`,
          textWidth,
        )}
      </text>
      <text> </text>
      {comments.length === 0 ? (
        <text fg={theme.muted}>{fitText("nothing yet — v in a diff, then c", textWidth)}</text>
      ) : (
        visible.map((row) => {
          if (row.kind === "header") {
            return (
              <text key={row.key} fg={theme.muted}>
                {fitText(`${row.path}  (${row.count})`, textWidth)}
              </text>
            );
          }
          if (row.kind === "pad") {
            return <text key={row.key}> </text>;
          }
          if (row.kind === "anchor") {
            // The code the comment was anchored to, so the list says what it is
            // ABOUT without a jump. Dim: it is context, not the comment.
            return (
              <box
                key={row.key}
                style={{
                  width: "100%",
                  height: 1,
                  flexDirection: "row",
                  // The same tints the diff paints, so a quoted line reads as
                  // added/removed here exactly as it does in the pane.
                  backgroundColor:
                    row.sign === "+"
                      ? diffTheme.addedContentBg
                      : row.sign === "-"
                        ? diffTheme.removedContentBg
                        : undefined,
                }}
              >
                <text>
                  {/* The diff's own rail and colours, so a quoted line carries
                      the same added/removed signal it does in the pane. */}
                  <span
                    fg={stackRailColor(
                      row.sign === "+" ? "addition" : row.sign === "-" ? "deletion" : "context",
                      diffTheme,
                      true,
                    )}
                  >
                    {diffRailMarker()}
                  </span>
                  <span fg={theme.muted}>{` ${String(row.line).padStart(gutterWidth)} `}</span>
                  <span
                    fg={
                      row.sign === "+"
                        ? theme.added
                        : row.sign === "-"
                          ? theme.removed
                          : theme.muted
                    }
                  >
                    {`${row.sign} `}
                  </span>
                  {(() => {
                    const spans = spansByComment.get(row.commentId)?.[row.at];
                    const prefix = 2 + gutterWidth + 3;
                    if (spans === undefined || spans.length === 0) {
                      return (
                        <span fg={theme.muted}>
                          {padText(row.code, Math.max(0, textWidth - prefix))}
                        </span>
                      );
                    }
                    return spans.map((span, i) => (
                      <span key={`s${i}`} fg={span.fg}>
                        {span.text}
                      </span>
                    ));
                  })()}
                </text>
              </box>
            );
          }
          const selected = row.index === cursor;
          return (
            <box
              key={row.key}
              style={{
                width: "100%",
                height: 1,
                flexDirection: "row",
                backgroundColor: selected ? theme.surfaceAlt : theme.surface,
              }}
            >
              <text>
                {/* No marker glyph and no indent: the selected row's background
                    stripe is the cursor, and the comment starting at the edge is
                    what separates it from the indented code above. Full width
                    also buys back the columns a marker would cost. */}
                <span fg={theme.text}>{padText(row.text, textWidth)}</span>
              </text>
            </box>
          );
        })
      )}
      <text> </text>
      {hintRows.map((row) => (
        <text key={row[0]?.id}>
          {row.map((hint, index) => (
            <Fragment key={hint.id}>
              <span fg={theme.accent}>{hint.keys}</span>
              <span fg={theme.muted}>
                {` ${hint.label}${index === row.length - 1 ? "" : " · "}`}
              </span>
            </Fragment>
          ))}
        </text>
      ))}
    </ModalFrame>
  );
}

export const ReviewModal = memo(ReviewModalComponent);
