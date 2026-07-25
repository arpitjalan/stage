import type { ScrollBoxRenderable } from "@opentui/core";
import { memo, useMemo, type RefObject } from "react";
import { groupReviewComments, type ReviewComment } from "../lib/reviewText";
import { fitText, measureTextWidth, padText } from "../../lib/text";
import { useScrollRowIntoView } from "../lib/scroll";
import { PaneShell } from "./PaneShell";
import type { StageTheme } from "../theme";

/** Selection marker + line-gutter gap + margin around a comment's body. */
const REVIEW_ROW_CHROME_W = 4;

/** One comment row, memoized like HitRow: a cursor move repaints only the two
 *  rows whose `selected` flag flipped. */
const CommentRow = memo(function CommentRow({
  comment,
  gutterWidth,
  contentWidth,
  selected,
  theme,
}: {
  comment: ReviewComment;
  gutterWidth: number;
  contentWidth: number;
  selected: boolean;
  theme: StageTheme;
}) {
  const bodyWidth = Math.max(1, contentWidth - gutterWidth - REVIEW_ROW_CHROME_W);
  const range =
    comment.start === comment.end ? String(comment.start) : `${comment.start}-${comment.end}`;
  const lines = comment.body.split("\n");
  // One row per comment: the first body line, marked when more follows, so a
  // long comment can't push the next one off the screen.
  const summary = `${lines[0] ?? ""}${lines.length > 1 ? " …" : ""}`;
  return (
    <box
      style={{
        width: "100%",
        height: 1,
        flexDirection: "row",
        backgroundColor: selected ? theme.panelAlt : theme.panel,
      }}
    >
      <box
        style={{
          width: 1,
          height: 1,
          backgroundColor: selected ? theme.accent : theme.panel,
        }}
      />
      <text>
        <span fg={theme.muted}>{`  ${padText(range, gutterWidth)}`}</span>
        <span fg={theme.text}>{`  ${fitText(summary, bodyWidth)}`}</span>
      </text>
    </box>
  );
});

/** One file-group header row (the dim path above its comments). */
const HeaderRow = memo(function HeaderRow({
  path,
  count,
  contentWidth,
  theme,
}: {
  path: string;
  count: number;
  contentWidth: number;
  theme: StageTheme;
}) {
  return (
    <box style={{ width: "100%", height: 1, backgroundColor: theme.panel }}>
      <text fg={theme.muted}>{fitText(`${path}  (${count})`, Math.max(1, contentWidth))}</text>
    </box>
  );
});

type ReviewRow =
  | { kind: "header"; key: string; path: string; count: number }
  | { kind: "comment"; key: string; comment: ReviewComment; index: number };

/**
 * The review-comment list in the main-pane slot: comments grouped by file,
 * each row a jump target. Cloned from ReferencesPane — the cursor highlight
 * and its scrolling live here; the controller owns the comments and the verbs.
 * Unwindowed like ReferencesPane: a review is tens of comments, not thousands.
 */
function ReviewPaneComponent({
  comments,
  cursor,
  focused,
  scrollRef,
  theme,
  title,
  width,
  onFocus,
}: {
  /** Already in display order (grouped by file); `cursor` indexes THIS list. */
  comments: ReviewComment[];
  cursor: number;
  focused: boolean;
  scrollRef: RefObject<ScrollBoxRenderable | null>;
  theme: StageTheme;
  title: string;
  width: number;
  onFocus: () => void;
}) {
  const contentWidth = Math.max(20, width - 2);
  const { rows, rowForComment, gutterWidth } = useMemo(() => {
    const built: ReviewRow[] = [];
    const rowForComment: number[] = [];
    let gutter = 1;
    let index = 0;
    for (const group of groupReviewComments(comments)) {
      built.push({
        kind: "header",
        key: `h:${group.path}:${index}`,
        path: group.path,
        count: group.comments.length,
      });
      for (const comment of group.comments) {
        const range =
          comment.start === comment.end ? String(comment.start) : `${comment.start}-${comment.end}`;
        gutter = Math.max(gutter, measureTextWidth(range));
        rowForComment[index] = built.length;
        built.push({ kind: "comment", key: `c:${comment.id}`, comment, index });
        index += 1;
      }
    }
    return { rows: built, rowForComment, gutterWidth: gutter };
  }, [comments]);

  // `title` as contentVersion (the ReferencesPane idiom): the count is in the
  // title, so adding a comment re-asserts cursor visibility.
  useScrollRowIntoView(scrollRef, rowForComment[cursor] ?? 0, { contentVersion: title });

  return (
    <PaneShell
      borderColor={focused ? theme.accent : theme.border}
      theme={theme}
      scrollRef={scrollRef}
      onMouseDown={onFocus}
      header={
        <text fg={focused ? theme.text : theme.muted}>
          {padText(title, Math.max(1, width - 2))}
        </text>
      }
    >
      <box style={{ width: "100%", flexDirection: "column" }}>
        {rows.length === 0 ? (
          <box style={{ width: "100%", paddingLeft: 1, paddingTop: 1 }}>
            <text fg={theme.muted}>
              {fitText("no review comments yet — v in a diff, then c", contentWidth)}
            </text>
          </box>
        ) : null}
        {rows.map((row) =>
          row.kind === "header" ? (
            <HeaderRow
              key={row.key}
              path={row.path}
              count={row.count}
              contentWidth={contentWidth}
              theme={theme}
            />
          ) : (
            <CommentRow
              key={row.key}
              comment={row.comment}
              gutterWidth={gutterWidth}
              contentWidth={contentWidth}
              selected={focused && row.index === cursor}
              theme={theme}
            />
          ),
        )}
      </box>
    </PaneShell>
  );
}

/** Memoized like ReferencesPane: unrelated shell re-renders skip the subtree. */
export const ReviewPane = memo(ReviewPaneComponent);
