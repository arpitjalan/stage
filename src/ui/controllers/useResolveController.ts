import { useRef, useState } from "react";
import { readWorktreeFile } from "../../core/blob";
import {
  conflictLensPatch,
  parseConflictFile,
  resolveConflictBlock,
  type ConflictBlock,
  type ConflictBlockRows,
  type ConflictChoice,
} from "../../core/conflicts";
import {
  FULL_DIFF_VIEW_LINES,
  MAX_SYNTHESIZED_PATCH_BYTES,
  patchRenderCost,
  patchToDiffFiles,
} from "../../core/diffs";
import { rewriteWorktreeFile, stageFile } from "../../core/mutations";
import type { StatusEntry } from "../../core/types";
import type { HunkDiffFile } from "../../hunkdiff/opentui";
import { clampIndex } from "../../lib/list";
import type { BindingHandlers, ControllerContext } from "./context";

export interface ResolveState {
  /** The conflicted entry as selected at entry time (space-stage compatible). */
  entry: StatusEntry;
  path: string;
  /** The full-context lens in hunkdiff's file model (display only). */
  file: HunkDiffFile;
  /** Body-row count + per-block row spans, from the lens. */
  bodyRows: number;
  blockRows: ConflictBlockRows[];
  /** Raw block content, for the changed-underneath check at pick time. */
  blocks: ConflictBlock[];
  oursLabel: string;
  theirsLabel: string;
  /** Active conflict block + which side a pick would take. */
  active: number;
  side: "ours" | "theirs";
  /** Snapshot pairs, newest last — z rewinds one pick, but ONLY while the
   *  file still holds exactly what that pick wrote (`after`): an external
   *  edit in between must never be clobbered by a bare keypress. */
  undo: Array<{ before: string; after: string }>;
}

/**
 * The conflict RESOLVE mode: a block cursor over the full-file conflict
 * lens. Picks rewrite the worktree file through the serialized mutation
 * queue and re-parse from disk; when the last conflict resolves, the mode
 * exits and offers to stage the file. Rendering happens in ResolvePane from
 * this state; the shell routes `resolve.*` bindings here.
 */
export function useResolveController(
  ctx: ControllerContext,
  deps: { onEnter: () => void; onExit: () => void; modalOpen: () => boolean },
) {
  const [resolve, setResolve] = useState<ResolveState | null>(null);
  // Ref-lockstep mirror (the settings-modal lesson): keystrokes BATCHED into
  // one tick ("l space" over a PTY) would otherwise read the pre-batch state
  // and pick the block the PREVIOUS render showed. Every write goes through
  // applyResolve; every handler reads the ref.
  const resolveRef = useRef<ResolveState | null>(null);
  const applyResolve = (
    update: ResolveState | null | ((current: ResolveState | null) => ResolveState | null),
  ) => {
    const next = typeof update === "function" ? update(resolveRef.current) : update;
    resolveRef.current = next;
    setResolve(next);
  };
  // One busy flag for enter/pick/undo: overlapping async writes would race
  // reloads and could push stale undo snapshots.
  const busyRef = useRef(false);
  // Every write bumps this; an in-flight watcher reload that started before
  // the write discards its (stale) result instead of clobbering fresh state.
  const writeSeqRef = useRef(0);

  type LoadResult =
    | { kind: "open"; state: ResolveState }
    // "resolved": the file reads fine but carries no parseable conflict.
    // "too-large": byte cap or render cost — the view must never truncate.
    // "unreadable": missing/binary — nothing to resolve here.
    // "not-utf8": lossy decode; a pick would rewrite bytes we cannot represent.
    | { kind: "resolved" | "too-large" | "unreadable" | "not-utf8" };

  const loadState = async (
    entry: StatusEntry,
    previous?: Pick<ResolveState, "active" | "side" | "undo">,
  ): Promise<LoadResult> => {
    const read = await readWorktreeFile(ctx.repo.root, entry.path, MAX_SYNTHESIZED_PATCH_BYTES);
    if (read.kind === "too-large") {
      return { kind: "too-large" };
    }
    if (read.kind !== "text") {
      return { kind: "unreadable" };
    }
    // The blob reader decodes LOSSILY (U+FFFD): resolving such a file would
    // write the replacement chars back over the original bytes. Refuse up
    // front — a legitimate U+FFFD in the file is conservatively refused too.
    if (read.text.includes("\uFFFD")) {
      return { kind: "not-utf8" };
    }
    const parsed = parseConflictFile(read.text);
    const lens = conflictLensPatch(entry.path, read.text, Number.POSITIVE_INFINITY);
    if (!parsed || !lens?.blockRows || lens.bodyRows === undefined) {
      return { kind: "resolved" };
    }
    // Same renderer hazard the staging editor guards: this view cannot
    // truncate (block spans index the full row space), and a sub-1MB file of
    // long wrapping lines can still mount far beyond the row circuit breaker.
    if (patchRenderCost(lens.patch) > FULL_DIFF_VIEW_LINES) {
      return { kind: "too-large" };
    }
    // maxLines null: no display truncation (guarded above).
    const files = patchToDiffFiles(lens.patch, `resolve:${entry.path}`, null);
    const file = files.length === 1 ? files[0] : undefined;
    if (!file) {
      return { kind: "resolved" };
    }
    return {
      kind: "open",
      state: {
        entry,
        path: entry.path,
        file,
        bodyRows: lens.bodyRows,
        blockRows: lens.blockRows,
        blocks: parsed.blocks,
        oursLabel: lens.oursLabel,
        theirsLabel: lens.theirsLabel,
        active: clampIndex(previous?.active ?? 0, parsed.blocks.length),
        side: previous?.side ?? "ours",
        undo: previous?.undo ?? [],
      },
    };
  };

  const exitResolve = () => {
    applyResolve(null);
    deps.onExit();
  };

  const enterResolve = async (entry: StatusEntry) => {
    if (busyRef.current) {
      return;
    }
    busyRef.current = true;
    try {
      const result = await loadState(entry);
      if (result.kind !== "open") {
        ctx.showNotice(
          result.kind === "too-large"
            ? "file too large for the resolve view — resolve in your editor, then space stages"
            : result.kind === "not-utf8"
              ? "file is not valid UTF-8 — resolve in your editor, then space stages"
              : result.kind === "resolved"
                ? // Covers both "already resolved, just unstaged" and marker-less
                  // conflicts (delete/modify), where staging as-is IS the resolution.
                  "no conflict markers — space stages the file as-is"
                : "no parseable conflict markers — resolve in your editor, then space stages",
        );
        return;
      }
      applyResolve(result.state);
      deps.onEnter();
    } catch (error) {
      ctx.reportError(error);
    } finally {
      busyRef.current = false;
    }
  };

  /** Offer to stage once every conflict in the file is gone (lazygit flow).
   *  The single modal slot may already be occupied (help opened mid-pick):
   *  never clobber it — a notice still tells the user what to do next. */
  const offerStage = (state: ResolveState) => {
    if (deps.modalOpen()) {
      ctx.showNotice(`conflicts resolved — space stages ${state.path}`);
      return;
    }
    ctx.confirm("Conflicts resolved", `Stage ${state.path}?`, () =>
      ctx.runAction(`staging ${state.path}`, `staged ${state.path}`, () =>
        stageFile(ctx.repo.root, state.entry),
      ),
    );
  };

  /** Reload from disk after a write (ours) or an external change (watcher).
   *  Cursor position/side come from the LIVE ref, not the caller's snapshot:
   *  a nav keypress landing during the write's async window must survive. */
  const reloadResolve = async (
    state: ResolveState,
    options: { offerStage?: boolean; staleUnless?: () => boolean } = {},
  ) => {
    try {
      const live = resolveRef.current ?? state;
      const result = await loadState(state.entry, {
        active: live.active,
        side: live.side,
        undo: state.undo,
      });
      // A pick/undo landed while this (watcher-triggered) reload was reading:
      // its snapshot predates the write — drop it, the write's own reload wins.
      if (options.staleUnless && !options.staleUnless()) {
        return;
      }
      if (result.kind === "open") {
        applyResolve(result.state);
        return;
      }
      exitResolve();
      // Only a genuinely RESOLVED file earns the stage offer — a vanished or
      // oversized file exiting the mode must not prompt to stage anything.
      if (options.offerStage && result.kind === "resolved") {
        offerStage(state);
      }
    } catch (error) {
      ctx.reportError(error);
      exitResolve();
    }
  };

  /** Reload if open — the shell calls this on every data refresh, so an
   *  external edit (the user's $EDITOR) re-parses instead of going stale. */
  const reloadIfOpen = async () => {
    if (resolveRef.current && !busyRef.current) {
      const seq = writeSeqRef.current;
      await reloadResolve(resolveRef.current, { staleUnless: () => seq === writeSeqRef.current });
    }
  };

  const pick = async (state: ResolveState, choice: ConflictChoice) => {
    if (busyRef.current) {
      return;
    }
    busyRef.current = true;
    try {
      const expected = state.blocks[state.active];
      if (!expected) {
        return;
      }
      // The mutate callback re-parses the CURRENT text inside the serialized
      // queue; `expected` pins the block the user was LOOKING at, so a file
      // that changed underneath declines instead of writing a blind pick.
      writeSeqRef.current += 1;
      let snapshot: { before: string; after: string } | null = null;
      const wrote = await rewriteWorktreeFile(ctx.repo.root, state.path, (current) => {
        const next = resolveConflictBlock(current, state.active, choice, {
          ours: expected.ours,
          theirs: expected.theirs,
        });
        if (next !== null) {
          snapshot = { before: current, after: next };
        }
        return next;
      });
      if (!wrote || snapshot === null) {
        ctx.showNotice("file changed on disk — reloading the conflicts");
        await reloadResolve(state);
        return;
      }
      const undo = [...state.undo, snapshot];
      ctx.bumpRefresh();
      await reloadResolve({ ...state, undo }, { offerStage: true });
    } catch (error) {
      ctx.reportError(error);
    } finally {
      busyRef.current = false;
    }
  };

  const undoPick = async (state: ResolveState) => {
    if (busyRef.current) {
      return;
    }
    const snapshot = state.undo.at(-1);
    if (snapshot === undefined) {
      ctx.showNotice("nothing to undo");
      return;
    }
    busyRef.current = true;
    try {
      writeSeqRef.current += 1;
      // Restore ONLY while the file still holds exactly what the pick wrote:
      // an external edit since then must never be clobbered by a keypress.
      const wrote = await rewriteWorktreeFile(ctx.repo.root, state.path, (current) =>
        current === snapshot.after ? snapshot.before : null,
      );
      if (!wrote) {
        ctx.showNotice("file changed since that pick — undo skipped");
        await reloadResolve({ ...state, undo: state.undo.slice(0, -1) });
        return;
      }
      ctx.bumpRefresh();
      await reloadResolve({ ...state, undo: state.undo.slice(0, -1) });
    } catch (error) {
      ctx.reportError(error);
    } finally {
      busyRef.current = false;
    }
  };

  const handlers: BindingHandlers = {
    "resolve.back": () => exitResolve(),
    "resolve.next": () =>
      applyResolve((current) =>
        current
          ? { ...current, active: clampIndex(current.active + 1, current.blocks.length) }
          : current,
      ),
    "resolve.prev": () =>
      applyResolve((current) =>
        current
          ? { ...current, active: clampIndex(current.active - 1, current.blocks.length) }
          : current,
      ),
    "resolve.side": () =>
      applyResolve((current) =>
        current ? { ...current, side: current.side === "ours" ? "theirs" : "ours" } : current,
      ),
    "resolve.pick": () => {
      const current = resolveRef.current;
      if (current) {
        void pick(current, current.side);
      }
    },
    "resolve.both": () => {
      const current = resolveRef.current;
      if (current) {
        void pick(current, "both");
      }
    },
    "resolve.undo": () => {
      const current = resolveRef.current;
      if (current) {
        void undoPick(current);
      }
    },
  };

  return { resolve, enterResolve, exitResolve, reloadIfOpen, handlers };
}
