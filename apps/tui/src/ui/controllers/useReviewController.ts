import { useMemo, useRef, useState } from "react";
import { clampIndex } from "../../lib/list";
import { copyToClipboard } from "../lib/clipboard";
import {
  groupReviewComments,
  reviewLocation,
  reviewRange,
  serializeReview,
  type AnchorLine,
  type ReviewComment,
} from "../lib/reviewText";
import type { BindingHandlers, ControllerContext } from "./context";

/** Everything the select-mode cursor knows about a comment before its body is
 *  typed: where it attaches, and the code it attached to. */
export interface ReviewDraft {
  path: string;
  fileId: string;
  origin: "worktree" | "index" | "other";
  start: number;
  end: number;
  side: "new" | "old";
  anchor: AnchorLine[];
  hidden: number;
  jumpLine: number | null;
}

/** Display order: files first-commented first, ascending line within a file —
 *  the same order ReviewPane renders and serializeReview writes. */
function orderedComments(comments: readonly ReviewComment[]): ReviewComment[] {
  return groupReviewComments(comments).flatMap((group) => group.comments);
}

/**
 * Owns the reviewer's comments: the list itself, the main-pane mask that shows
 * it (#), and the verbs over one comment (edit, delete, jump) or the whole
 * review (copy). No git — v1's only output is the clipboard. The shell renders
 * the mask and routes `review` keys here; useMainSelect hands over a draft.
 */
export function useReviewController(
  ctx: ControllerContext,
  deps: {
    /** Opening the mask focuses the main pane (the list is what you act on). */
    onOpen: () => void;
    /** review.pick: open the commented file at the comment's first line. */
    onJump: (comment: ReviewComment) => void;
  },
) {
  const [comments, setComments] = useState<ReviewComment[]>([]);
  // The ref-mirror rule (useMainSelect's header): keys coalescing into one
  // tick must each see the previous key's result. State exists to re-render.
  const commentsRef = useRef<ReviewComment[]>(comments);
  const applyComments = (next: ReviewComment[]) => {
    commentsRef.current = next;
    setComments(next);
  };
  // The list lives in the modal slot; `openRef` mirrors it so the toggle and
  // the jump can read it without threading modal state back in.
  const openRef = useRef(false);
  const applyOpen = (next: boolean) => {
    openRef.current = next;
    if (next) {
      ctx.openModal({ kind: "review" });
    } else {
      ctx.closeModal();
    }
  };
  // Anchored by comment id so an insert above the cursor doesn't shift it;
  // the index is the fallback once that comment is gone (RefCursor's idiom).
  const cursorRef = useRef<{ id: number | null; index: number }>({ id: null, index: 0 });
  const [cursorIndex, setCursorIndex] = useState(0);
  const nextIdRef = useRef(1);

  const resolveCursor = (list: readonly ReviewComment[]) => {
    const ordered = orderedComments(list);
    const byId =
      cursorRef.current.id !== null
        ? ordered.findIndex((comment) => comment.id === cursorRef.current.id)
        : -1;
    return byId >= 0 ? byId : clampIndex(cursorRef.current.index, ordered.length);
  };
  const applyCursor = (list: readonly ReviewComment[], index: number) => {
    const ordered = orderedComments(list);
    const clamped = clampIndex(index, ordered.length);
    cursorRef.current = { id: ordered[clamped]?.id ?? null, index: clamped };
    setCursorIndex(clamped);
  };
  const currentComment = (): ReviewComment | null =>
    orderedComments(commentsRef.current)[resolveCursor(commentsRef.current)] ?? null;

  const moveCursor = (move: number | "first" | "last") => {
    const list = commentsRef.current;
    const count = list.length;
    const current = resolveCursor(list);
    const target = move === "first" ? 0 : move === "last" ? count - 1 : current + move;
    applyCursor(list, target);
  };

  /** Ask for a body, then record the comment. The mode that produced the draft
   *  stays open behind the modal — a reviewer leaves several. */
  // The comment being composed INLINE, as a card in the diff. Body in state,
  // not a ref: the card's height is measured from it, so every keystroke must
  // re-render and re-measure (hunk does the same — see AgentInlineNote).
  type Draft = ReviewDraft & { body: string; editingId?: number };
  const [draftNote, setDraftNote] = useState<Draft | null>(null);
  const draftRef = useRef<Draft | null>(null);
  const applyDraft = (next: Draft | null) => {
    draftRef.current = next;
    setDraftNote(next);
  };

  /**
   * c in select mode. Normally opens the composer INLINE at the anchor — but a
   * card can only attach to a NEW-side row (insertNoteRows), and a deletion-only
   * selection has none. Composing inline there would lock the keyboard into
   * `noteEdit` with nothing on screen to type into, so those fall back to the
   * modal, which needs no anchor row.
   */
  const beginComment = (draft: ReviewDraft) => {
    if (draft.side === "new") {
      applyDraft({ ...draft, body: "" });
      return;
    }
    ctx.openModal({
      kind: "comment",
      title: `comment on ${draft.path}:${reviewRange(draft)}`,
      initial: "",
      onSubmit: (body) => {
        ctx.closeModal();
        recordComment(draft, body);
      },
    });
  };

  const cancelDraft = () => {
    if (draftRef.current) {
      applyDraft(null);
      ctx.showNotice("comment discarded");
    }
  };

  const saveDraft = () => {
    const draft = draftRef.current;
    if (!draft) {
      return;
    }
    const body = draft.body.trim();
    if (body === "") {
      // Empty reads as "never mind", matching the modal it replaced.
      cancelDraft();
      return;
    }
    applyDraft(null);
    if (draft.editingId !== undefined) {
      const id = draft.editingId;
      applyComments(
        commentsRef.current.map((entry) => (entry.id === id ? { ...entry, body } : entry)),
      );
      ctx.showNotice("updated comment");
      return;
    }
    recordComment(draft, body);
  };

  /** Record a finished comment and put the list cursor on it. */
  const recordComment = (draft: ReviewDraft, body: string) => {
    const comment: ReviewComment = { id: (nextIdRef.current += 1), body, ...draft };
    const next = [...commentsRef.current, comment];
    applyComments(next);
    applyCursor(
      next,
      orderedComments(next).findIndex((entry) => entry.id === comment.id),
    );
    ctx.showNotice(`commented ${draft.path}:${reviewRange(draft)} (${next.length} total)`);
  };

  const copyReview = () => {
    const list = commentsRef.current;
    if (list.length === 0) {
      ctx.showNotice("no review comments to copy");
      return;
    }
    if (!copyToClipboard(serializeReview(list))) {
      ctx.showNotice(`review too large to copy (${list.length} comments)`);
      return;
    }
    const files = groupReviewComments(list).length;
    ctx.showNotice(
      `copied review — ${list.length} comment${list.length === 1 ? "" : "s"} in ${files} file${
        files === 1 ? "" : "s"
      }`,
    );
  };

  /**
   * e: jump to the commented line and reopen the composer THERE, so editing
   * reads like writing. Falls back to the modal for the two cases a card cannot
   * be placed at: an old-side (deletion) anchor has no new-side row, and a
   * comment made on a non-worktree diff cannot be jumped to at all.
   */
  const editComment = () => {
    const comment = currentComment();
    if (!comment) {
      return;
    }
    if (comment.side === "new" && comment.origin === "worktree" && comment.jumpLine !== null) {
      applyOpen(false);
      deps.onJump(comment);
      applyDraft({ ...comment, body: comment.body, editingId: comment.id });
      return;
    }
    ctx.openModal({
      kind: "comment",
      title: `edit comment on ${reviewLocation(comment)}`,
      initial: comment.body,
      onSubmit: (body) => {
        ctx.closeModal();
        applyComments(
          commentsRef.current.map((entry) =>
            entry.id === comment.id ? { ...entry, body } : entry,
          ),
        );
        ctx.showNotice("updated comment");
      },
    });
  };

  const deleteComment = () => {
    const comment = currentComment();
    if (!comment) {
      return;
    }
    // A typed comment is work: it goes through the confirm modal like any
    // other loss.
    // The confirm takes the one modal slot, evicting this list — so both of its
    // exits put the list back, or a delete (or a change of mind) would dump the
    // reviewer out of the review.
    const reopen = openRef.current;
    ctx.openModal({
      kind: "confirm",
      title: "Delete comment?",
      message: reviewLocation(comment),
      action: () => {
        const next = commentsRef.current.filter((entry) => entry.id !== comment.id);
        applyComments(next);
        applyCursor(next, cursorRef.current.index);
        ctx.showNotice(`deleted comment (${next.length} left)`);
        if (reopen) {
          applyOpen(true);
        }
      },
      onCancel: () => {
        if (reopen) {
          applyOpen(true);
        }
      },
    });
  };

  const pickComment = () => {
    const comment = currentComment();
    if (!comment) {
      return;
    }
    // The jump reads the WORKTREE file. Refuse anything whose line numbers
    // address a different blob rather than open the wrong line silently: a
    // stash or historical diff, the STAGED copy of a path (index-side numbers,
    // which unstaged edits above them shift), or a deletion with nothing left
    // on the new side to land on.
    if (comment.origin === "index") {
      ctx.showNotice("comment is on the staged copy — its lines are index-side");
      return;
    }
    if (comment.origin !== "worktree") {
      ctx.showNotice("comment was made on a non-worktree diff");
      return;
    }
    if (comment.jumpLine === null) {
      ctx.showNotice("no line left in the working file to open");
      return;
    }
    applyOpen(false);
    deps.onJump(comment);
  };

  // The files/explorer badge: comments per PATH, not per fileId — the sidebar
  // lists paths, and the working tree's staged and unstaged copies of one path
  // are one row there.
  //
  // ANCESTOR DIRECTORIES ARE IN THE MAP TOO, pre-aggregated here: a dir row's
  // badge is then one O(1) lookup by row.path instead of a scan of its
  // descendant items. The scan is what fileTree's own build pass exists to
  // avoid ("replacing a per-dir-row scan of the whole item list that turned
  // quadratic on big trees") — reintroducing it for the badge would walk every
  // descendant of every emitted dir row on each explorer refresh, ~N lookups
  // of guaranteed-zero work in a 50k-file repo with no comments at all. This
  // pass is O(comments·depth) and does nothing when there are none. Dir and
  // file keys cannot collide: one path is never both in a tree.
  //
  // A dir total therefore counts every comment UNDER that path, not just the
  // ones whose file the panel currently lists — the review outlives a commit
  // that drops a path out of Files, exactly as the review list itself does.
  const countsByPath = useMemo(() => {
    const counts = new Map<string, number>();
    for (const comment of comments) {
      const segments = comment.path.split("/");
      let prefix = "";
      for (const [index, segment] of segments.entries()) {
        prefix = index === 0 ? segment : `${prefix}/${segment}`;
        counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
      }
    }
    return counts;
  }, [comments]);

  const handlers: BindingHandlers = {
    // The mask is global: # opens it from anywhere — including select mode,
    // whose isolated chain gets its own copy of the row — and # under it
    // closes it (`global` is last in the chain, so `review` never claims #).
    "global.review": () => {
      if (openRef.current) {
        applyOpen(false);
        return;
      }
      applyCursor(commentsRef.current, resolveCursor(commentsRef.current));
      applyOpen(true);
      deps.onOpen();
    },
    "review.pick": () => pickComment(),
    "review.copy": () => copyReview(),
    "review.edit": () => editComment(),
    "review.delete": () => deleteComment(),
    "review.down": () => moveCursor(1),
    "review.up": () => moveCursor(-1),
    "review.first": () => moveCursor("first"),
    "review.last": () => moveCursor("last"),
    "review.back": () => applyOpen(false),
    "noteEdit.save": () => saveDraft(),
    "noteEdit.cancel": () => cancelDraft(),
  };

  // Identity-stable: DiffRowView compares these by reference, so a fresh object
  // per render would re-render the composing row on every parent render.
  const noteDraft = useMemo(
    () => ({
      onInput: (body: string) =>
        applyDraft(draftRef.current ? { ...draftRef.current, body } : null),
      onSave: () => saveDraft(),
      onCancel: () => cancelDraft(),
    }),
    [],
  );

  return {
    comments,
    countsByPath,
    /** Index into the DISPLAY order (ReviewPane derives the same order). */
    cursor: Math.min(cursorIndex, Math.max(0, comments.length - 1)),
    title: `review comments (${comments.length})`,
    beginComment,
    /** The composer's live draft, or null — the shell turns it into an InlineNote. */
    draftNote,
    /** True while the textarea owns the keyboard (contextChain isolates it). */
    composing: draftNote !== null,
    noteDraft,
    handlers,
  };
}
