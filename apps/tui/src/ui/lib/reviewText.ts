// The reviewer arc's data model and its handoff text. Pure: no git, no
// renderer, no React — the clipboard is unobservable through the TUI harness
// (OSC 52 → stdout, a no-op without a TTY), so the exact bytes are pinned by
// unit tests here and the TUI tests only assert the notice.

// The one renderer dependency is a TYPE: InlineNote is the diff stream's
// projection of a comment, and notesByFile below is the only place the two
// models meet.
import type { InlineNote } from "../../hunkdiff/opentui";

/** One anchor line, stored STRUCTURED so serializeReview does all formatting
 *  (the gutter is right-aligned per comment, which pre-rendered strings could
 *  not express). */
export interface AnchorLine {
  /** The line number to print. New-side when the row has one, else old-side. */
  line: number;
  /** Which side `line` came from — a mixed +/- range has both. */
  side: "new" | "old";
  /** "+", "-", or " ". */
  sign: string;
  /** Rendered code, no gutter. */
  code: string;
}

export interface ReviewComment {
  /** Monotonic; the React key and the edit/delete handle. */
  id: number;
  /** Repo-relative, for display and the handoff text. */
  path: string;
  /**
   * HunkDiffFile.id — `${sourceId}:${index}:${path}`. THE routing key for the
   * inline card: the working-tree overview renders the SAME path twice
   * (unstaged and staged sections) with different ids, and the staged copy's
   * new-side numbers are index-side, so a path-routed card would land on the
   * wrong lines there.
   */
  fileId: string;
  /**
   * Which BLOB the comment's line numbers address, so review.pick knows whether
   * opening the file on disk means the same lines. Per FILE, not per view: the
   * working-tree overview shows one path in both sections, and its "Staged
   * changes" copy is HEAD→index, whose new-side numbers are index-side and can
   * differ from disk by every unstaged edit above them.
   */
  origin: "worktree" | "index" | "other";
  /**
   * The new-side line review.pick should open, or null when the file on disk
   * has none to offer. Recorded at comment time because it cannot be recovered
   * later: a pure-deletion comment's start/end are OLD-side numbers, so jumping
   * to `start` would land off by the size of the deletion. For those this holds
   * the nearest surviving new-side line — where the deleted code used to be.
   */
  jumpLine: number | null;
  /** 1-based inclusive, addressing `side`. */
  start: number;
  end: number;
  /** "old" ONLY when the selection held nothing but deletion rows (no new-side
   *  numbers exist there). */
  side: "new" | "old";
  /** Verbatim, may be multi-line. */
  body: string;
  /** Captured AT COMMENT TIME so the handoff stays self-contained if the agent
   *  edits the file underneath. Capped at ANCHOR_MAX_LINES. */
  anchor: AnchorLine[];
  /**
   * Anchor rows the cap dropped. Recorded rather than derived: `end - start +
   * 1` counts LINE NUMBERS, and a selection is not always one row per number —
   * a range spanning a collapsed gap skips numbers, and a mixed +/- range has
   * deletion rows that contribute no new-side number at all. Deriving it would
   * overstate the hidden count in exactly the prompt an agent reads.
   */
  hidden: number;
}

/** How many anchor rows a comment carries; the rest become a "… (N more)" row. */
export const ANCHOR_MAX_LINES = 10;

/** `42` / `42-44` — the lines a comment addresses. The inline card's header,
 *  the notice's suffix, and half of reviewLocation, all from one place. */
export function reviewRange(comment: Pick<ReviewComment, "start" | "end">): string {
  return comment.start === comment.end ? `${comment.start}` : `${comment.start}-${comment.end}`;
}

/** `path:42` / `path:42-44`, with the old-side selections named as such. */
export function reviewLocation(comment: ReviewComment): string {
  return `${comment.path}:${reviewRange(comment)}${comment.side === "old" ? " (deleted lines)" : ""}`;
}

/**
 * Comments grouped for display and serialization: files in FIRST-COMMENTED
 * order (append order is the reviewer's reading order), ascending `start`
 * within a file. Grouping keys on `path`, not `fileId` — the handoff text
 * addresses files, and the working tree's staged/unstaged copies of one path
 * are one file to the agent reading it.
 */
export function groupReviewComments(
  comments: readonly ReviewComment[],
): Array<{ path: string; comments: ReviewComment[] }> {
  const groups: Array<{ path: string; comments: ReviewComment[] }> = [];
  const byPath = new Map<string, { path: string; comments: ReviewComment[] }>();
  for (const comment of comments) {
    let group = byPath.get(comment.path);
    if (!group) {
      group = { path: comment.path, comments: [] };
      byPath.set(comment.path, group);
      groups.push(group);
    }
    group.comments.push(comment);
  }
  for (const group of groups) {
    // Stable: equal starts keep append order (two comments on one line).
    group.comments.sort((a, b) => a.start - b.start);
  }
  return groups;
}

/**
 * The inline cards' routing table: the notes each RENDERED file body should
 * draw, keyed by that body's current HunkDiffFile.id (MainPane's `notes`; the
 * stream forwards per body, never broadcasts).
 *
 * Routing is by `fileId` with a path fallback. The id is load-bearing (the
 * working-tree overview renders one path in BOTH sections and the staged copy's
 * new-side numbers are index-side), but it embeds the file's ORDINAL in its
 * bulk patch — `${sourceId}:${index}:${path}` — so an unrelated file turning
 * dirty renumbers it and the comment's frozen id names a file that no longer
 * exists. The fallback restores the card, and applies ONLY when the stream
 * renders that path exactly once (select mode's re-anchor rule): with two
 * copies on screen, drawing on the wrong one is worse than drawing on neither.
 *
 * Old-side comments render NO CARD — a comment made on a pure-deletion
 * selection addresses old-side numbers, and the default file view has dropped
 * those rows entirely; there is nothing to anchor a card to. It stays in the
 * `#` list.
 *
 * The arrays are the map's own and are handed out BY REFERENCE (HunkReviewStream
 * forwards `.get(id)` with no wrapper): DiffRowView's memo compares rows by
 * reference, so a per-render wrapper would rebuild every mounted row on every
 * coalesced scroll frame.
 */
export function notesByFile(
  comments: readonly ReviewComment[],
  files: readonly { id: string; path: string }[],
  /** The comment being composed, routed and placed exactly like a saved one so
   *  the composer appears where the card will. */
  draft?: {
    fileId: string;
    path: string;
    start: number;
    end: number;
    body: string;
    /** Set while EDITING: that comment is hidden, so the composer replaces its
     *  card instead of appearing beside a stale copy of itself. */
    editingId?: number;
  } | null,
): Map<string, readonly InlineNote[]> {
  const rendered = new Set(files.map((file) => file.id));
  // path → its only id, or null when the path is rendered more than once.
  const uniqueByPath = new Map<string, string | null>();
  for (const file of files) {
    uniqueByPath.set(file.path, uniqueByPath.has(file.path) ? null : file.id);
  }
  const byFileId = new Map<string, InlineNote[]>();
  for (const comment of comments) {
    if (comment.side !== "new" || comment.id === draft?.editingId) {
      continue;
    }
    const fileId = rendered.has(comment.fileId)
      ? comment.fileId
      : (uniqueByPath.get(comment.path) ?? null);
    if (fileId === null) {
      continue;
    }
    const notes = byFileId.get(fileId) ?? [];
    notes.push({
      id: comment.id,
      // The card sits under the LAST line of the range, so the reader has read
      // the code the comment is about before reaching it.
      line: comment.end,
      label: reviewRange(comment),
      start: comment.start,
      end: comment.end,
      body: comment.body,
    });
    byFileId.set(fileId, notes);
  }
  if (draft) {
    const fileId = rendered.has(draft.fileId)
      ? draft.fileId
      : (uniqueByPath.get(draft.path) ?? null);
    if (fileId !== null) {
      const existing = byFileId.get(fileId) ?? [];
      byFileId.set(fileId, [
        ...existing,
        {
          id: -1, // the composer has no comment id yet; -1 cannot collide
          line: draft.end,
          label: draft.start === draft.end ? `${draft.start}` : `${draft.start}-${draft.end}`,
          start: draft.start,
          end: draft.end,
          body: draft.body,
          draft: true,
        },
      ]);
    }
  }
  return byFileId;
}

/** The rendered-file list notesByFile routes on: every diff/commit file the
 *  main pane draws, in reading order. Structural, so MainPane and the
 *  controllers derive it identically. */
export function renderedReviewFiles(content: {
  kind: string;
  files?: readonly { id: string; path?: string }[];
  sections?: readonly { files: readonly { id: string; path?: string }[] }[];
}): Array<{ id: string; path: string }> {
  const files =
    content.kind === "commit"
      ? (content.files ?? [])
      : content.kind === "diff"
        ? (content.sections ?? []).flatMap((section) => section.files)
        : [];
  return files.map((file) => ({ id: file.id, path: file.path ?? file.id }));
}

/** One comment as its location/body/anchor block (no trailing newline). */
function renderComment(comment: ReviewComment): string {
  const bodyLines = comment.body.split("\n");
  const lines = [`${reviewLocation(comment)} — ${bodyLines[0] ?? ""}`.trimEnd()];
  for (const continuation of bodyLines.slice(1)) {
    lines.push(`  ${continuation}`.trimEnd());
  }
  const gutter = comment.anchor.reduce(
    (widest, entry) => Math.max(widest, String(entry.line).length),
    1,
  );
  for (const entry of comment.anchor) {
    lines.push(`    ${String(entry.line).padStart(gutter)} ${entry.sign} ${entry.code}`.trimEnd());
  }
  if (comment.hidden > 0) {
    lines.push(`    … (${comment.hidden} more line${comment.hidden === 1 ? "" : "s"})`);
  }
  return lines.join("\n");
}

/**
 * The handoff text an agent is meant to act on: a one-line brief, then every
 * comment as `path:lines — body` over the code it was anchored to. Empty input
 * yields "" (the caller refuses to copy nothing).
 */
export function serializeReview(comments: readonly ReviewComment[]): string {
  if (comments.length === 0) {
    return "";
  }
  const groups = groupReviewComments(comments);
  const fileCount = groups.length;
  const header =
    `Code review of ${fileCount} file${fileCount === 1 ? "" : "s"}, ` +
    `${comments.length} comment${comments.length === 1 ? "" : "s"}. Address each.`;
  const blocks = groups.flatMap((group) => group.comments.map(renderComment));
  return [header, ...blocks].join("\n\n");
}
