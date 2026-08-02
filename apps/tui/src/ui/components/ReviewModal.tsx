import { Fragment, memo, useMemo } from "react";
import { groupReviewComments, type ReviewComment } from "../lib/reviewText";
import { fitText, measureTextWidth, padText } from "../../lib/text";
import { bindingHints, type KeyHint } from "../keys";
import { ModalFrame, modalTextWidth } from "./Modals";
import type { StageTheme } from "../theme";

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

/** Anchor lines shown per comment. The list is an INDEX, not the handoff text:
 *  enough code to recognise the site, never enough for one comment to push the
 *  next off the window. The full anchor still goes to the clipboard. */
const LIST_ANCHOR_LINES = 2;

/** Selection marker + gutter gap + margin around a row's text. */
const ROW_CHROME_W = 4;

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
  | { kind: "comment"; key: string; comment: ReviewComment; index: number }
  | { kind: "anchor"; key: string; line: number; sign: string; code: string }
  | { kind: "more"; key: string; hidden: number };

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
        const range =
          comment.start === comment.end ? String(comment.start) : `${comment.start}-${comment.end}`;
        gutter = Math.max(gutter, measureTextWidth(range));
        rowForComment[index] = built.length;
        built.push({ kind: "comment", key: `c:${comment.id}`, comment, index });
        for (const entry of comment.anchor.slice(0, LIST_ANCHOR_LINES)) {
          built.push({
            kind: "anchor",
            key: `a:${comment.id}:${entry.line}`,
            line: entry.line,
            sign: entry.sign,
            code: entry.code,
          });
        }
        const hidden = comment.anchor.length - LIST_ANCHOR_LINES;
        if (hidden > 0) {
          built.push({ kind: "more", key: `m:${comment.id}`, hidden });
        }
        index += 1;
      }
    }
    return { rows: built, rowForComment, gutterWidth: gutter };
  }, [comments]);

  // The frame grows to the content and modalGeometry clamps it; the window
  // below then fits whatever survived that clamp, so a long review scrolls
  // instead of silently losing its tail off the bottom.
  const chromeRows = FRAME_CHROME_ROWS + hintRows.length;
  const wanted = rows.length + chromeRows;
  const contentHeight = Math.min(wanted, Math.max(6, terminalHeight - 4));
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
          if (row.kind === "more") {
            return (
              <text key={row.key} fg={theme.muted}>
                {fitText(
                  `${" ".repeat(gutterWidth + ROW_CHROME_W)}… ${row.hidden} more line${
                    row.hidden === 1 ? "" : "s"
                  }`,
                  textWidth,
                )}
              </text>
            );
          }
          if (row.kind === "anchor") {
            // The code the comment was anchored to, so the list says what it is
            // ABOUT without a jump. Dim: it is context, not the comment.
            return (
              <text key={row.key} fg={theme.muted}>
                {fitText(
                  `${" ".repeat(gutterWidth + ROW_CHROME_W)}${String(row.line).padStart(
                    gutterWidth,
                  )} ${row.sign} ${row.code}`,
                  textWidth,
                )}
              </text>
            );
          }
          const selected = row.index === cursor;
          const bodyLines = row.comment.body.split("\n");
          const summary = `${bodyLines[0] ?? ""}${bodyLines.length > 1 ? " …" : ""}`;
          const range =
            row.comment.start === row.comment.end
              ? String(row.comment.start)
              : `${row.comment.start}-${row.comment.end}`;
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
                <span fg={selected ? theme.accent : theme.muted}>{selected ? "▌ " : "  "}</span>
                <span fg={theme.muted}>{padText(range, gutterWidth)}</span>
                <span fg={theme.text}>
                  {`  ${fitText(summary, Math.max(1, textWidth - gutterWidth - ROW_CHROME_W))}`}
                </span>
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
