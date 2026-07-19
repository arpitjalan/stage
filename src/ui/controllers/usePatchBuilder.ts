import { useRef, useState } from "react";
import { FULL_DIFF_VIEW_LINES, patchRenderCost, patchToDiffFiles } from "../../core/diffs";
import {
  applyCustomPatch,
  movePatchToCommit,
  movePatchToIndex,
  movePatchToNewCommit,
  movePatchToNewCommitBefore,
  removePatchFromCommit,
} from "../../core/mutations";
import type { HunkSelection, ParsedPatch, PatchTransform } from "../../core/patch";
import {
  listCommitFiles,
  loadCommitFilePatch,
  renderBuilderPatch,
  type BuilderFile,
  type CommitFileEntry,
} from "../../core/patchBuild";
import type { Commit, RepoActivity } from "../../core/types";
import type { AppTheme, HunkDiffFile } from "../../hunkdiff/opentui";
import { clampIndex } from "../../lib/list";
import { copyToClipboard } from "../lib/clipboard";
import { buildPatchRows, type PatchRow } from "../lib/patchLayout";
import { stagingAlignmentError } from "../lib/stagingView";
import type { BindingHandlers, ControllerContext } from "./context";

/**
 * Custom patch building (lazygit's ctrl+p) — the UI half. The BUILDER is
 * session state in the revision-lens mold: it survives leaving the mode (esc
 * peels editor → picker → browsing, the patch stays), shows an indicator, and
 * auto-drops when its commit stops resolving (a rewrite orphaned it). One
 * builder, one commit: selecting on a second commit requires a reset first,
 * and history-rewriting actions are guarded off while a patch is active —
 * both lazygit's rules (its PatchBuilder.Start/checkCanChangeContext).
 *
 * Selections are stored per file as hunk/line-index sets over the file's
 * `parent..commit` patch (immutable content — a sha's diff never changes, so
 * the cached parse can't go stale). "whole" covers the non-editable shapes
 * (new/deleted/rename/binary), which are whole-file-only (patchBuild.ts).
 */

/** Per-file cached patch + what of it is in the builder. */
interface BuilderFileState {
  entry: CommitFileEntry;
  /** Loaded lazily on first line-edit or whole-toggle of a non-listed need. */
  parsed?: ParsedPatch;
  rawText?: string;
  selection: "whole" | Map<number, Set<number>> | null;
}

export interface PatchBuilderState {
  sha: string;
  shortHash: string;
  subject: string;
  files: BuilderFileState[];
}

/** The picker mode: builder + a cursor over its files. */
export interface PatchPickerState {
  cursor: number;
}

/** The line-editor mode over one file of the commit. */
export interface PatchEditState {
  path: string;
  parsed: ParsedPatch;
  rows: PatchRow[];
  file: HunkDiffFile;
  cursor: number;
  anchor: number | null;
}

/** What the picker renders per file: inclusion glyph + names. */
export interface PickerRow {
  entry: CommitFileEntry;
  inclusion: "none" | "partial" | "whole";
}

export function usePatchBuilder(
  ctx: ControllerContext,
  deps: {
    onEnterMode: () => void;
    onExitMode: () => void;
    diffTheme: () => AppTheme;
    /** Recent commits, for the move-to-selected-commit destination menu. */
    commits: () => Commit[];
    /** The verbs are inert while an operation is paused. */
    activity: () => RepoActivity;
    /** True when no TRACKED change is pending. The rebase verbs need it;
     *  untracked files are irrelevant (see App's treeClean). */
    treeClean: () => boolean;
  },
) {
  const [builder, setBuilder] = useState<PatchBuilderState | null>(null);
  const [picker, setPickerState] = useState<PatchPickerState | null>(null);
  const [edit, setEdit] = useState<PatchEditState | null>(null);
  // Ref mirror: resetBuilder runs from async verb closures where the render
  // snapshot of `picker` is stale; mode exit must be decided on live state.
  const pickerRef = useRef(picker);
  const setPicker = (
    next: PatchPickerState | null | ((p: PatchPickerState | null) => PatchPickerState | null),
  ) => {
    const value = typeof next === "function" ? next(pickerRef.current) : next;
    pickerRef.current = value;
    setPickerState(value);
  };
  // Same lockstep pattern as the modal ref: batched keys must not act on a
  // stale builder snapshot mid-toggle.
  const builderRef = useRef(builder);
  const applyBuilder = (
    updater: (current: PatchBuilderState | null) => PatchBuilderState | null,
  ) => {
    const next = updater(builderRef.current);
    builderRef.current = next;
    setBuilder(next);
  };
  const busyRef = useRef(false);

  // ── builder bookkeeping ─────────────────────────────────────────────────────

  const fileState = (path: string) => builderRef.current?.files.find((f) => f.entry.path === path);

  const selectionOf = (state: BuilderFileState): "whole" | HunkSelection[] => {
    if (state.selection === "whole") {
      return "whole";
    }
    if (!state.selection) {
      return [];
    }
    return [...state.selection.entries()].map(([hunkIndex, lineIndexes]) => ({
      hunkIndex,
      lineIndexes,
    }));
  };

  const inclusionOf = (state: BuilderFileState): PickerRow["inclusion"] => {
    if (state.selection === "whole") {
      return "whole";
    }
    if (!state.selection || state.selection.size === 0) {
      return "none";
    }
    // Line-selected: "whole" only when every changed line of every hunk is
    // in. Display-only equivalence: renderPatch still emits the sub-patch
    // shape for it (proven equal to the raw hunk by the engine's goldens),
    // never switching to rawText.
    if (state.parsed) {
      const allIn = state.parsed.hunks.every((hunk, hunkIndex) => {
        const selected = (state.selection as Map<number, Set<number>>).get(hunkIndex);
        return hunk.lines.every(
          (line, lineIndex) => line.kind === "context" || selected?.has(lineIndex) === true,
        );
      });
      return allIn ? "whole" : "partial";
    }
    return "partial";
  };

  const pickerRows = (): PickerRow[] =>
    (builder?.files ?? []).map((state) => ({ entry: state.entry, inclusion: inclusionOf(state) }));

  /** The aggregate patch in one DIRECTION (see renderBuilderPatch's header:
   *  keep-new for the at-commit reverse verbs, keep-old for forward applies),
   *  or a notice-shaped error. */
  const renderPatch = (transform: PatchTransform): { patch: string } | { error: string } => {
    const current = builderRef.current;
    if (!current) {
      return { error: "no custom patch — build one with ctrl+p on a commit" };
    }
    const files: BuilderFile[] = [];
    for (const state of current.files) {
      const selection = selectionOf(state);
      if (selection !== "whole" && selection.length === 0) {
        continue;
      }
      if (!state.parsed || state.rawText === undefined) {
        return { error: `patch for ${state.entry.path} not loaded — reopen the file` };
      }
      files.push({ patch: state.parsed, rawText: state.rawText, selection });
    }
    return renderBuilderPatch(files, transform);
  };

  const isEmpty = () =>
    !builderRef.current ||
    builderRef.current.files.every((state) => {
      const selection = selectionOf(state);
      return selection !== "whole" && selection.length === 0;
    });

  // ── mode entry/exit ─────────────────────────────────────────────────────────

  /** ctrl+p on a commit: open (or reopen) the picker. lazygit's one-builder
   *  rule: a DIFFERENT commit demands a reset first. */
  const enterPicker = async (commit: Commit) => {
    if (busyRef.current) {
      return;
    }
    const current = builderRef.current;
    if (current && current.sha !== commit.hash && !isEmpty()) {
      ctx.showNotice(`already building a patch from ${current.shortHash} — ctrl+p → reset first`);
      return;
    }
    busyRef.current = true;
    try {
      if (!current || current.sha !== commit.hash) {
        const entries = await listCommitFiles(ctx.repo.root, commit.hash);
        if (entries.length === 0) {
          ctx.showNotice("cannot build a patch here (merge commit, or no files)");
          return;
        }
        applyBuilder(() => ({
          sha: commit.hash,
          shortHash: commit.shortHash,
          subject: commit.subject,
          files: entries.map((entry) => ({ entry, selection: null })),
        }));
      }
      setPicker({ cursor: 0 });
      deps.onEnterMode();
    } catch (error) {
      ctx.reportError(error);
    } finally {
      busyRef.current = false;
    }
  };

  const exitPicker = () => {
    setPicker(null);
    deps.onExitMode();
    // The builder object deliberately SURVIVES even when empty: an in-flight
    // space-toggle (ensureLoaded is a real git spawn) may still land after
    // this esc, and dropping here would silently discard that keypress. An
    // empty builder is inert — the indicator and the guards key on
    // isActive(), and enterPicker on another commit replaces it freely.
  };

  /** Load one file's patch into the builder cache (idempotent). */
  const ensureLoaded = async (path: string): Promise<BuilderFileState | null> => {
    const current = builderRef.current;
    const state = fileState(path);
    if (!current || !state) {
      return null;
    }
    if (state.parsed && state.rawText !== undefined) {
      return state;
    }
    const loaded = await loadCommitFilePatch(
      ctx.repo.root,
      current.sha,
      state.entry.path,
      state.entry.origPath,
    );
    if ("error" in loaded) {
      ctx.showNotice(loaded.error);
      return null;
    }
    applyBuilder((b) =>
      b
        ? {
            ...b,
            files: b.files.map((f) =>
              f.entry.path === path ? { ...f, parsed: loaded.patch, rawText: loaded.rawText } : f,
            ),
          }
        : b,
    );
    return fileState(path) ?? null;
  };

  /** Enter the line editor for the picker's selected file. */
  const enterEdit = async (path: string) => {
    if (busyRef.current) {
      return;
    }
    busyRef.current = true;
    try {
      const state = await ensureLoaded(path);
      if (!state?.parsed || state.rawText === undefined) {
        return;
      }
      if (!state.parsed.isEditable || state.parsed.hunks.length === 0) {
        ctx.showNotice("whole-file only (new/deleted/renamed/binary) — space toggles it");
        return;
      }
      if (patchRenderCost(state.rawText) > FULL_DIFF_VIEW_LINES) {
        ctx.showNotice("file too large for line selection — space takes it whole");
        return;
      }
      const files = patchToDiffFiles(state.rawText, `patchbuild:${path}`, null);
      const file = files.length === 1 ? files[0] : undefined;
      if (!file) {
        ctx.showNotice("whole-file only — space toggles it");
        return;
      }
      const rows = buildPatchRows(state.parsed);
      // The same load-time alignment proof as the staging editor: a
      // misaligned file must never open (ui/lib/stagingView's invariant).
      const misalignment = stagingAlignmentError(rows, file, deps.diffTheme());
      if (misalignment) {
        throw new Error(`patch rows misaligned with renderer — ${misalignment}`);
      }
      setEdit({ path, parsed: state.parsed, rows, file, cursor: 0, anchor: null });
    } catch (error) {
      ctx.reportError(error);
    } finally {
      busyRef.current = false;
    }
  };

  /** Drop the whole builder (reset verb, invalidation, post-verb cleanup). */
  const resetBuilder = (notice?: string) => {
    applyBuilder(() => null);
    setEdit(null);
    if (pickerRef.current) {
      setPicker(null);
      deps.onExitMode();
    }
    if (notice) {
      ctx.showNotice(notice);
    }
  };

  /** Refresh hook: a rewritten/vanished commit orphans the builder. */
  const dropIfStale = (stillReachable: boolean) => {
    const current = builderRef.current;
    if (current && !stillReachable) {
      resetBuilder(`commit ${current.shortHash} is gone from this branch — custom patch dropped`);
    }
  };

  // ── selection toggles ───────────────────────────────────────────────────────

  const toggleWholeFile = async (path: string) => {
    const state = await ensureLoaded(path);
    if (!state) {
      return;
    }
    applyBuilder((b) =>
      b
        ? {
            ...b,
            files: b.files.map((f) =>
              f.entry.path === path
                ? { ...f, selection: inclusionOf(f) === "whole" ? null : "whole" }
                : f,
            ),
          }
        : b,
    );
  };

  /** Toggle the edit cursor's rows (or v-range) in the file's selection. */
  const toggleEditRows = () => {
    const editState = edit;
    const current = builderRef.current;
    if (!editState || !current) {
      return;
    }
    const start =
      editState.anchor === null ? editState.cursor : Math.min(editState.anchor, editState.cursor);
    const end =
      editState.anchor === null ? editState.cursor : Math.max(editState.anchor, editState.cursor);
    // Collect the change-line (hunk, line) pairs the range covers; a lone
    // hunk-header cursor means the whole hunk (the staging editor's rule).
    const targets: Array<{ hunkIndex: number; lineIndex: number }> = [];
    for (let index = start; index <= end; index += 1) {
      const row = editState.rows[index];
      if (!row) {
        continue;
      }
      if (row.type === "line") {
        if (row.kind !== "context") {
          targets.push({ hunkIndex: row.hunkIndex, lineIndex: row.lineIndex });
        }
      } else if (start === end) {
        editState.parsed.hunks[row.hunkIndex]?.lines.forEach((line, lineIndex) => {
          if (line.kind !== "context") {
            targets.push({ hunkIndex: row.hunkIndex, lineIndex });
          }
        });
      }
    }
    if (targets.length === 0) {
      return;
    }
    applyBuilder((b) => {
      if (!b) {
        return b;
      }
      return {
        ...b,
        files: b.files.map((f) => {
          if (f.entry.path !== editState.path || !f.parsed) {
            return f;
          }
          // Normalize "whole" into explicit line sets first, then toggle:
          // all targeted lines in → remove them; any missing → add all.
          const map = new Map<number, Set<number>>();
          if (f.selection === "whole") {
            f.parsed.hunks.forEach((hunk, hunkIndex) => {
              const lines = new Set<number>();
              hunk.lines.forEach((line, lineIndex) => {
                if (line.kind !== "context") {
                  lines.add(lineIndex);
                }
              });
              if (lines.size > 0) {
                map.set(hunkIndex, lines);
              }
            });
          } else if (f.selection) {
            for (const [hunkIndex, lines] of f.selection) {
              map.set(hunkIndex, new Set(lines));
            }
          }
          const allIn = targets.every((t) => map.get(t.hunkIndex)?.has(t.lineIndex) === true);
          for (const t of targets) {
            let lines = map.get(t.hunkIndex);
            if (allIn) {
              lines?.delete(t.lineIndex);
              if (lines && lines.size === 0) {
                map.delete(t.hunkIndex);
              }
            } else {
              if (!lines) {
                lines = new Set();
                map.set(t.hunkIndex, lines);
              }
              lines.add(t.lineIndex);
            }
          }
          return { ...f, selection: map.size > 0 ? map : null };
        }),
      };
    });
    // Collapse the v-range after a toggle, like the staging editor's apply.
    setEdit((e) => (e ? { ...e, anchor: null } : e));
  };

  /** Rows of the OPEN editor that are currently in the patch (for the tint). */
  const includedEditRows = (): Set<number> => {
    const included = new Set<number>();
    const editState = edit;
    const state = editState ? fileState(editState.path) : undefined;
    const selection = state?.selection;
    if (!editState || !selection) {
      return included;
    }
    editState.rows.forEach((row, index) => {
      if (row.type !== "line" || row.kind === "context") {
        return;
      }
      const inSelection =
        selection === "whole" ? true : (selection.get(row.hunkIndex)?.has(row.lineIndex) ?? false);
      if (inSelection) {
        included.add(index);
      }
    });
    return included;
  };

  // ── the verbs menu ──────────────────────────────────────────────────────────

  const runVerb = (progress: string, done: string, action: () => Promise<unknown>) => {
    // Verbs mutate history: leave the mode first so the paused-conflict flow
    // (banner, C/x) is fully visible if the replay stops.
    setEdit(null);
    if (pickerRef.current) {
      setPicker(null);
      deps.onExitMode();
    }
    // The action calls resetBuilder() itself on success; a failed or PAUSED
    // verb keeps the builder so the user can still apply the patch by hand
    // (see patchBuild.ts's conflict contract).
    void ctx.runAction(progress, done, action, ctx.conflictInterceptor);
  };

  const askMessage = (title: string, onSubmit: (message: string) => void) => {
    ctx.openModal({
      kind: "input",
      title,
      placeholder: "commit message",
      initial: "",
      onSubmit: (message) => {
        ctx.closeModal();
        onSubmit(message);
      },
    });
  };

  const openOptionsMenu = () => {
    const current = builderRef.current;
    if (!current || isEmpty()) {
      ctx.showNotice("no custom patch — build one with ctrl+p on a commit");
      return;
    }
    // A paused operation owns the repo: even the plain applies would hit a
    // conflicted index (lazygit's menu is likewise unreachable mid-pause).
    if (deps.activity() !== "normal") {
      ctx.showNotice("finish the current operation first (C continue · x abort)");
      return;
    }
    // Both directions rendered up front: forward (keep-old) for the applies,
    // reverse (keep-new) for the at-commit verbs — see renderBuilderPatch.
    const forward = renderPatch("keep-old");
    const reverse = renderPatch("keep-new");
    if ("error" in forward || "error" in reverse) {
      ctx.showNotice("error" in forward ? forward.error : (reverse as { error: string }).error);
      return;
    }
    const sha = current.sha;
    const short = current.shortHash;
    const root = ctx.repo.root;
    const clean = deps.treeClean();
    // Items carry their own run closures: indexes stay meaningless, so
    // conditional items (the dirty-tree gating below) cannot misroute picks.
    const items: Array<{ label: string; danger?: boolean; run: () => void }> = [
      { label: "reset the custom patch", run: () => resetBuilder("custom patch reset") },
      {
        label: "apply to worktree",
        run: () =>
          void ctx.runAction("applying custom patch", "applied custom patch", () =>
            applyCustomPatch(root, forward.patch, false),
          ),
      },
      {
        label: "apply in reverse",
        run: () =>
          void ctx.runAction("applying custom patch in reverse", "applied in reverse", () =>
            applyCustomPatch(root, reverse.patch, true),
          ),
      },
    ];
    if (clean) {
      // The history verbs only exist on a clean tree — hiding beats offering
      // a pick that immediately refuses. NOT lazygit parity: lazygit shows
      // them regardless of dirt (its menu gate, WorkingTreeState().None(),
      // is about paused OPERATIONS, not modified files) and stashes around
      // move-to-index. Ours is the conservative shape until the choreography
      // grows lazygit's stash dance — see TODO.
      items.push(
        {
          label: `remove from commit ${short}`,
          danger: true,
          run: () =>
            runVerb(`removing patch from ${short}`, `removed patch from ${short}`, async () => {
              await removePatchFromCommit(root, sha, reverse.patch);
              resetBuilder();
            }),
        },
        {
          label: "move to the index",
          danger: true,
          run: () =>
            runVerb("moving patch to the index", "patch moved to the index", async () => {
              await movePatchToIndex(root, sha, reverse.patch);
              resetBuilder();
            }),
        },
        {
          label: "move to a new commit after…",
          danger: true,
          run: () =>
            askMessage(`New commit after ${short}`, (message) =>
              runVerb("splitting into a new commit", "split into a new commit", async () => {
                await movePatchToNewCommit(root, sha, reverse.patch, message);
                resetBuilder();
              }),
            ),
        },
        {
          label: "move to a new commit before…",
          danger: true,
          run: () =>
            askMessage(`New commit before ${short}`, (message) =>
              runVerb("splitting into a new commit", "split into a new commit", async () => {
                await movePatchToNewCommitBefore(root, sha, forward.patch, message);
                resetBuilder();
              }),
            ),
        },
        {
          label: "move to another commit…",
          danger: true,
          run: () => {
            // Destination via a menu of recent commits (lazygit navigates the
            // panel instead — recorded divergence; a menu keeps it modal).
            const candidates = deps.commits().filter((commit) => commit.hash !== sha);
            if (candidates.length === 0) {
              ctx.showNotice("no other commit to move to");
              return;
            }
            ctx.openModal({
              kind: "menu",
              title: "Move patch to…",
              items: candidates.map((commit) => ({
                label: `${commit.shortHash} ${commit.subject.slice(0, 60)}`,
              })),
              selectedIndex: 0,
              onPick: (destIndex) => {
                ctx.closeModal();
                const dest = candidates[destIndex];
                if (!dest) {
                  return;
                }
                runVerb(
                  `moving patch to ${dest.shortHash}`,
                  `patch moved to ${dest.shortHash}`,
                  async () => {
                    // The core picks the leg and the matching shape.
                    await movePatchToCommit(root, sha, dest.hash, {
                      forward: forward.patch,
                      reverse: reverse.patch,
                    });
                    resetBuilder();
                  },
                );
              },
            });
          },
        },
      );
    }
    // lazygit appends the clipboard copy unconditionally; the aggregate
    // patch in its FORWARD (canonical diff) shape.
    items.push({
      label: "copy patch to clipboard",
      run: () => {
        // The return is the ONLY over-budget signal (OSC 52 has no reply);
        // ignoring it made "patch copied" lie for >72KB patches.
        ctx.showNotice(copyToClipboard(forward.patch) ? "patch copied" : "patch too large to copy");
      },
    });
    ctx.openModal({
      kind: "menu",
      title: `Custom patch @ ${short}`,
      items: items.map(({ label, danger }) => ({ label, danger })),
      selectedIndex: 0,
      onPick: (index) => {
        ctx.closeModal();
        items[index]?.run();
      },
    });
  };

  // ── handlers ────────────────────────────────────────────────────────────────

  const movePicker = (delta: number | "first" | "last") => {
    setPicker((p) => {
      if (!p || !builderRef.current) {
        return p;
      }
      const count = builderRef.current.files.length;
      const next =
        delta === "first" ? 0 : delta === "last" ? count - 1 : clampIndex(p.cursor + delta, count);
      return { ...p, cursor: next };
    });
  };

  const moveEdit = (delta: number | "first" | "last") => {
    setEdit((e) => {
      if (!e) {
        return e;
      }
      const next =
        delta === "first"
          ? 0
          : delta === "last"
            ? e.rows.length - 1
            : clampIndex(e.cursor + delta, e.rows.length);
      return { ...e, cursor: next };
    });
  };

  const hunkJump = (direction: 1 | -1) => {
    setEdit((e) => {
      if (!e) {
        return e;
      }
      const headers = e.rows
        .map((row, index) => ({ row, index }))
        .filter(({ row }) => row.type === "hunk");
      const next =
        direction === 1
          ? headers.find(({ index }) => index > e.cursor)
          : [...headers].reverse().find(({ index }) => index < e.cursor);
      return next ? { ...e, cursor: next.index } : e;
    });
  };

  const selectedPickerFile = () => builderRef.current?.files[pickerCursor()]?.entry.path;
  const pickerCursor = () => picker?.cursor ?? 0;

  const handlers: BindingHandlers = {
    "pbfiles.down": () => movePicker(1),
    "pbfiles.up": () => movePicker(-1),
    "pbfiles.first": () => movePicker("first"),
    "pbfiles.last": () => movePicker("last"),
    "pbfiles.toggle": () => {
      const path = selectedPickerFile();
      if (path) {
        void toggleWholeFile(path);
      }
    },
    "pbfiles.open": () => {
      const path = selectedPickerFile();
      if (path) {
        void enterEdit(path);
      }
    },
    "pbfiles.options": () => openOptionsMenu(),
    "pbfiles.back": () => exitPicker(),

    "pbedit.down": () => moveEdit(1),
    "pbedit.up": () => moveEdit(-1),
    "pbedit.first": () => moveEdit("first"),
    "pbedit.last": () => moveEdit("last"),
    "pbedit.nextHunk": () => hunkJump(1),
    "pbedit.prevHunk": () => hunkJump(-1),
    "pbedit.select": () =>
      setEdit((e) => (e ? { ...e, anchor: e.anchor === null ? e.cursor : null } : e)),
    "pbedit.toggle": () => toggleEditRows(),
    "pbedit.options": () => openOptionsMenu(),
    "pbedit.back": () => setEdit(null),
  };

  return {
    builder,
    picker,
    edit,
    pickerRows,
    includedEditRows,
    handlers,
    enterPicker,
    openOptionsMenu,
    dropIfStale,
    /** True while a non-empty patch exists — the history-edit guard. */
    isActive: () => !isEmpty(),
  };
}
