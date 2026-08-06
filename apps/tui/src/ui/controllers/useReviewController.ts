import { useMemo, useRef, useState } from "react";
import { createHostClient, detectHost } from "../../host";
import { resolveAgents, type AgentRow } from "../../host/resolveAgent";
import { errorSummary } from "../../host/socket";
import { isSendTimeout, type HostClient, type SendOutcome } from "../../host/types";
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
import type { ActiveModal, BindingHandlers, ControllerContext } from "./context";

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
 * review (copy, send). No git: the review's outputs are the clipboard and, when
 * stage runs inside an agent host, the agent next door. The shell renders the
 * mask and routes `review` keys here; useMainSelect hands over a draft.
 */
export function useReviewController(
  ctx: ControllerContext,
  deps: {
    /** Opening the mask focuses the main pane (the list is what you act on). */
    onOpen: () => void;
    /** review.pick: open the commented file at the comment's first line. */
    onJump: (comment: ReviewComment) => void;
    /** Live modal read for the send's identity guard (useCustomCommands' idiom)
     *  — the agent list is a round trip, and whatever the reviewer opened in the
     *  meantime must not be evicted by a picker they have moved on from. */
    activeModal: () => ActiveModal | null;
    /** A comment was RECORDED (not cancelled) — select mode drops its range. */
    onCommentSaved?: () => void;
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
  // The exact object handed to the slot, for the send's identity guard: the
  // list is reopened as a FRESH object every time, so comparing identity (not
  // `kind`) also catches a close-and-reopen across the agent-list round trip.
  const listModalRef = useRef<ActiveModal | null>(null);
  const applyOpen = (next: boolean) => {
    openRef.current = next;
    if (next) {
      const modal: ActiveModal = { kind: "review" };
      listModalRef.current = modal;
      ctx.openModal(modal);
    } else {
      listModalRef.current = null;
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
      deps.onCommentSaved?.();
      ctx.showNotice("updated comment");
      return;
    }
    recordComment(draft, body);
  };

  /** Record a finished comment and put the list cursor on it. */
  const recordComment = (draft: ReviewDraft, body: string) => {
    deps.onCommentSaved?.();
    const comment: ReviewComment = { id: (nextIdRef.current += 1), body, ...draft };
    const next = [...commentsRef.current, comment];
    applyComments(next);
    applyCursor(
      next,
      orderedComments(next).findIndex((entry) => entry.id === comment.id),
    );
    ctx.showNotice(`commented ${draft.path}:${reviewRange(draft)} (${next.length} total)`);
  };

  /** Copy the review; false when it exceeded the OSC 52 budget. Composes NO
   *  notice — `y` and the send fallback need different wording, and a fallback
   *  reusing copyReview's would bury the reason it fell back. */
  const copyReviewText = (list: readonly ReviewComment[]): boolean =>
    copyToClipboard(serializeReview(list));

  const reviewCounts = (list: readonly ReviewComment[]): string => {
    const files = groupReviewComments(list).length;
    return `${list.length} comment${list.length === 1 ? "" : "s"} in ${files} file${
      files === 1 ? "" : "s"
    }`;
  };

  const copyReview = () => {
    const list = commentsRef.current;
    if (list.length === 0) {
      ctx.showNotice("no review comments to copy");
      return;
    }
    if (!copyReviewText(list)) {
      ctx.showNotice(`review too large to copy (${list.length} comments)`);
      return;
    }
    ctx.showNotice(`copied review — ${reviewCounts(list)}`);
  };

  // The agent host, resolved once and lazily. detectHost is a pure env read and
  // the client holds no connection (one request per call), so there is nothing
  // to tear down and nothing to do at mount.
  const clientRef = useRef<HostClient | null | undefined>(undefined);
  const hostClient = (): HostClient | null => {
    if (clientRef.current === undefined) {
      const host = detectHost();
      clientRef.current = host ? createHostClient(host) : null;
    }
    return clientRef.current;
  };
  const sendingRef = useRef(false);

  /** What both the picker rows and the sent notice call an agent. */
  const agentLabel = (agent: AgentRow) => agent.name ?? agent.agent;

  /**
   * The picker's disambiguator. herdr's ids are short and the tab/pane pair is
   * an address the reviewer can act on. cmux gives every row the SAME id twice
   * (its tab tier is deliberately disabled — see src/host/cmux.ts), so the pair
   * would be 73 characters of duplicated uuid in a modal with no windowing; the
   * client puts cmux's short `surface:N` handle in `title` for exactly this.
   */
  const agentAddress = (agent: AgentRow) =>
    agent.tabId === agent.paneId ? (agent.title ?? agent.paneId) : `${agent.tabId}/${agent.paneId}`;

  /** One picker row. Empty parts are dropped rather than rendered as a dangling
   *  separator — cmux reports no per-surface status at all. */
  const agentRow = (agent: AgentRow) =>
    [agentLabel(agent), agentAddress(agent), agent.status]
      .filter((part) => part !== undefined && part !== "")
      .join(" · ");

  /** The send didn't happen: say why in one line, and leave the review on the
   *  clipboard so the handoff still works by hand. */
  const copyFallback = (reason: unknown, list: readonly ReviewComment[]) => {
    const why = errorSummary(reason);
    ctx.showNotice(
      copyReviewText(list) ? `✗ ${why} — copied instead` : `✗ ${why}; review too large to copy`,
    );
  };

  const deliver = async (
    client: HostClient,
    agent: AgentRow,
    snapshot: readonly ReviewComment[],
  ) => {
    let outcome: SendOutcome;
    try {
      // Sent verbatim, with NO leading separator. The host appends to whatever
      // the composer holds, so a half-typed draft still welds onto the front of
      // the review — accepted, because we never clear text we did not write and
      // an empty composer is the normal case. A leading newline "fixed" that
      // rare weld by putting a blank first line in every single send, which
      // reads as a bug in the common one.
      outcome = await client.send(agent.paneId, serializeReview(snapshot));
    } catch (error) {
      if (isSendTimeout(error)) {
        // The write is atomic — a slow answer does not mean it missed, so
        // copying "as well" would only invite sending the review twice.
        ctx.showNotice("✗ send timed out — may have arrived, not copied");
        return;
      }
      copyFallback(error, snapshot);
      return;
    }
    try {
      await client.focus(agent.paneId);
    } catch {
      // Best effort: the review HAS landed, so a focus failure must never be
      // reported as a failed send.
    }
    if (outcome.kind === "delivered-not-submitted") {
      // The text IS in the composer, so this is NOT a fallback case: copying
      // "as well" would only invite pasting the review a second time on top of
      // itself. Say what is left to do instead.
      ctx.showNotice(
        `review is in ${agentLabel(agent)}'s composer, unsent (${outcome.reason}) — press enter there`,
      );
      return;
    }
    ctx.showNotice(`sent review to ${agentLabel(agent)} — ${reviewCounts(snapshot)}`);
  };

  /**
   * The ambiguous case: let the reviewer choose. Returns false when the flow
   * was ABANDONED instead — `agent.list` is a round trip, and the modal slot
   * holds one modal, so a picker opened blind would evict whatever the reviewer
   * opened while it was in flight (esc out of the list, then settings) and then
   * send a review they had walked away from.
   *
   * Takes ownership of `sendingRef` when it does open: the flag is what keeps a
   * second `s` from starting a parallel send, and the reviewer has not chosen
   * yet — so it is cleared by the pick's delivery or by the dismissal, not by
   * sendReview's `finally`.
   */
  const pickAgent = (
    client: HostClient,
    agents: readonly AgentRow[],
    snapshot: readonly ReviewComment[],
  ): boolean => {
    // `s` is only reachable FROM the list, so anything else in the slot (or no
    // list at all) means the reviewer has moved on since the round trip began.
    if (!openRef.current || deps.activeModal() !== listModalRef.current) {
      return false;
    }
    // The picker takes the one modal slot, evicting this list — so every exit
    // puts it back (deleteComment's idiom), or picking an agent would dump the
    // reviewer out of the review they were reading.
    const reopen = openRef.current;
    ctx.openModal({
      kind: "menu",
      title: "Send review to",
      items: agents.map((agent) => ({
        // The address is in the row because this branch exists precisely
        // because the choice is ambiguous — the rows must not be. Status is
        // shown and never gated on: a working agent queues the paste cleanly.
        label: agentRow(agent),
        description: agent.cwd,
      })),
      selectedIndex: 0,
      onPick: (index) => {
        // The menu gate's enter branch does not close for us.
        ctx.closeModal();
        if (reopen) {
          applyOpen(true);
        }
        const agent = agents[index];
        if (!agent) {
          sendingRef.current = false;
          return;
        }
        // The list is back on screen while the write is still in flight and no
        // notice has fired yet, so `s` looks inert — hold the flag until the
        // delivery settles or a second press sends the review twice.
        void deliver(client, agent, snapshot).finally(() => {
          sendingRef.current = false;
        });
      },
      onCancel: () => {
        sendingRef.current = false;
        if (reopen) {
          applyOpen(true);
        }
      },
    });
    return true;
  };

  /**
   * s in the review list: hand the whole review to a coding agent next door,
   * which types it into that agent's composer and submits it as one turn.
   *
   * Everything that can go wrong is expected and recoverable (no host, no agent
   * in this workspace, a server that moved), so failures are notices with the
   * review left on the clipboard — never reportError, and never runAction,
   * which exists for git mutations and their refresh.
   */
  const sendReview = async () => {
    if (sendingRef.current) {
      return;
    }
    // ONE snapshot for the whole flow: a delete during the picker must not make
    // the notice disagree with what was actually sent.
    const snapshot = commentsRef.current;
    if (snapshot.length === 0) {
      ctx.showNotice("no review comments to send");
      return;
    }
    const client = hostClient();
    if (!client) {
      // Defensive — without a host the binding has no keys to press.
      copyFallback("no agent host", snapshot);
      return;
    }
    sendingRef.current = true;
    // The picker keeps the flag alive past this call (see pickAgent): it
    // returns at once, but the send has not happened yet.
    let handedOver = false;
    try {
      // One survey, not a listAgents() then a self(): cmux answers both from the
      // same enumeration, and asking twice cost a third round trip whose only
      // outcome could be disagreeing with the first (see HostClient.survey).
      const { self, agents } = await client.survey();
      const resolved = resolveAgents(agents, self);
      if (resolved.kind === "none") {
        copyFallback("no agent in this workspace", snapshot);
      } else if (resolved.kind === "one") {
        await deliver(client, resolved.agent, snapshot);
      } else {
        handedOver = pickAgent(client, resolved.agents, snapshot);
      }
    } catch (error) {
      copyFallback(error, snapshot);
    } finally {
      // In a finally so a throw can never wedge `s` for the session.
      if (!handedOver) {
        sendingRef.current = false;
      }
    }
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
    "review.send": () => void sendReview(),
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
