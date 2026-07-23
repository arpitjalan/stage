import { useRef } from "react";
import {
  amendIntoCommit,
  autosquashFixups,
  cherryPick,
  createFixupCommit,
  dropCommit,
  editCommitRange,
  fixupCommit,
  moveCommit,
  resetToCommit,
  checkoutCommitDetached,
  revertCommit,
  revertCommits,
  rewriteAuthors,
  squashCommit,
  type ResetMode,
} from "../../core/mutations";
import type { AuthorChange } from "../../core/author";
import { loadCommitDetails } from "../../core/commits";
import { loadCommitPatchText } from "../../core/diffs";
import { openUrlCommand } from "../../core/editor";
import { commitUrl, resolveOriginService } from "../../core/hostingService";
import type { Commit, CommitDetails, Remote, RepoActivity, StatusModel } from "../../core/types";
import { copyToClipboard } from "../lib/clipboard";
import type { BindingHandlers, ControllerContext } from "./context";

/**
 * Commits-panel history editing plus cherry-pick. Every action rewrites
 * history, so all are refused while another operation is in progress.
 */
export function useHistoryActions(
  ctx: ControllerContext,
  deps: {
    selectedCommit: () => Commit | undefined;
    /** The reflog panel's selected entry in Commit shape (reflog.checkout /
     *  reflog.reset reuse the commits-panel paths). */
    selectedReflogCommit?: () => Commit | undefined;
    /** Range selection (panel order, newest first); null = none active. */
    selectedRangeCommits?: () => Commit[] | null;
    /** Drop the active range (called when a range verb actually runs). */
    clearRange?: () => void;
    activity: () => RepoActivity;
    status: () => StatusModel | null;
    stagedCount: () => number;
    /** True while a custom patch is being built (blocks history rewrites). */
    patchActive?: () => boolean;
    /** True while the log is path-filtered — the visible list is non-contiguous,
     *  so parent-relative verbs (squash into previous, etc.) would target a
     *  hidden commit. Such handlers refuse with a notice while this holds. */
    pathFilterActive?: () => boolean;
    /** True while the commits panel's `/`-substring filter is active — like a
     *  path filter, it hides neighbors, so the visible list is non-contiguous.
     *  moveSelected refuses under it: a move would swap with a HIDDEN neighbor
     *  and the cursor nudge (which clamps against the FULL, unfiltered list)
     *  would misland onto the wrong visible row. */
    commitsFilterActive?: () => boolean;
    /** Whether this sha is the panel's HEAD row (the no-rebase shortcut). */
    isHeadCommit?: (sha: string) => boolean;
    openRewordModal: (target: Commit) => Promise<void>;
    /** Remotes, for resolving origin's URL (opening a commit in the browser). */
    remotes?: () => Remote[];
    /** Custom forge-host config (config.json `services`). */
    services?: () => Record<string, string> | undefined;
    /** Fire-and-forget OS command runner (opening a URL in the browser). */
    runExternal?: (command: string, options: { suspend: boolean }) => Promise<void>;
    /** Advance the commits cursor by delta rows (clamped) — a move gives both
     *  swapped commits new shas, so identity restore can't follow; the cursor
     *  is nudged to the moved commit's new position instead (see moveSelected). */
    nudgeCommitCursor?: (delta: number) => void;
  },
) {
  // A move is in flight: a second press would plan against a sha the rebase
  // already replaced, so it is swallowed until runAction settles (see below).
  const moveBusyRef = useRef(false);
  // Parent-relative / span-based verbs read the visible list as contiguous; a
  // path filter breaks that, so they refuse rather than act on a hidden commit.
  const filterGate = () => {
    if (deps.pathFilterActive?.()) {
      ctx.showNotice("✗ not available while log is filtered — esc to clear");
      return true;
    }
    return false;
  };

  const guardHistory = (action: () => void) => {
    if (deps.activity() !== "normal") {
      ctx.showNotice("finish the current operation first (C continue · x abort)");
      return;
    }
    // lazygit's rule while a custom patch is active: history rewrites would
    // orphan the patch's commit — the builder's own verbs (or a reset) first.
    if (deps.patchActive?.()) {
      ctx.showNotice("custom patch active — use ctrl+p (or reset it) first");
      return;
    }
    action();
  };

  /** The active multi-commit range, or null (no range / a one-row range —
   *  which falls through to the single-commit paths, anchor cleared). */
  const activeRange = (): Commit[] | null => {
    const range = deps.selectedRangeCommits?.() ?? null;
    if (range !== null && range.length <= 1) {
      deps.clearRange?.();
      return null;
    }
    return range;
  };

  /** "3 commits (abc1234‥def5678)" — ranges are contiguous panel rows, so
   *  first/last name the span. */
  const spanLabel = (targets: Commit[]) =>
    `${targets.length} commits (${targets[0]!.shortHash}‥${targets[targets.length - 1]!.shortHash})`;

  const confirmDropRange = (targets: Commit[]) => {
    ctx.confirm("Drop commits?", `Remove ${spanLabel(targets)} from history (one rebase).`, () => {
      deps.clearRange?.();
      return ctx.runAction(
        `dropping ${targets.length} commits`,
        `dropped ${targets.length} commits`,
        () =>
          editCommitRange(
            ctx.repo.root,
            targets.map((commit) => commit.hash),
            "drop",
          ),
        ctx.conflictInterceptor,
      );
    });
  };

  /** Meld the whole span into the commit below it — lazygit's range squash.
   *  Confirmed (unlike the single squash) because it rewrites N commits. */
  const confirmSquashRange = (targets: Commit[], mode: "squash" | "fixup") => {
    ctx.confirm(
      `${mode === "squash" ? "Squash" : "Fix up"} commits?`,
      `Meld ${spanLabel(targets)} into the commit below the selection${
        mode === "fixup" ? ", discarding their messages" : ""
      }.`,
      () => {
        deps.clearRange?.();
        return ctx.runAction(
          `${mode === "squash" ? "squashing" : "fixing up"} ${targets.length} commits`,
          `${mode === "squash" ? "squashed" : "fixed up"} ${targets.length} commits`,
          () =>
            editCommitRange(
              ctx.repo.root,
              targets.map((commit) => commit.hash),
              mode,
            ),
          ctx.conflictInterceptor,
        );
      },
    );
  };

  const confirmDrop = (target: Commit) => {
    ctx.confirm(
      "Drop commit?",
      `Remove ${target.shortHash} "${target.subject}" from history (rebase).`,
      () =>
        ctx.runAction(
          `dropping ${target.shortHash}`,
          `dropped ${target.shortHash}`,
          () => dropCommit(ctx.repo.root, target.hash),
          ctx.conflictInterceptor,
        ),
    );
  };

  const squashSelected = (target: Commit, mode: "squash" | "fixup") => {
    void ctx.runAction(
      `${mode === "squash" ? "squashing" : "fixing up"} ${target.shortHash}`,
      `${mode === "squash" ? "squashed" : "fixed up"} ${target.shortHash} into its parent`,
      () =>
        mode === "squash"
          ? squashCommit(ctx.repo.root, target.hash)
          : fixupCommit(ctx.repo.root, target.hash),
      ctx.conflictInterceptor,
    );
  };

  // lazygit's moveUp/moveDownCommit: swap the selected commit one step through
  // history via a one-shot planned rebase. No confirm — a move is the most
  // reversible rewrite there is (the single-squash/fixup precedent; only RANGE
  // rewrites confirm).
  const moveSelected = (direction: "up" | "down") =>
    guardHistory(() => {
      // Adjacency verb: a filtered list hides the neighbor it would swap with.
      // Both the path filter (filterGate) AND the `/`-substring filter narrow
      // the list — the nudge clamps against the unfiltered length, so a move
      // under either filter would misland the cursor. Refuse under both.
      if (filterGate()) {
        return;
      }
      if (deps.commitsFilterActive?.()) {
        ctx.showNotice("✗ not available while log is filtered — esc to clear");
        return;
      }
      if (activeRange()) {
        ctx.showNotice("select a single commit to move");
        return;
      }
      const target = deps.selectedCommit();
      if (!target) {
        return;
      }
      if (moveBusyRef.current) {
        return;
      }
      moveBusyRef.current = true;
      void ctx
        .runAction(
          `moving ${target.shortHash} ${direction}`,
          `moved ${target.shortHash} ${direction}`,
          async () => {
            const result = await moveCommit(ctx.repo.root, target.hash, direction);
            // Both swapped commits got new shas, so restoreSelection (keyed by
            // hash) can't follow — it would clamp to the OTHER commit's row and
            // a second press would ping-pong. Nudge to the moved commit's new
            // position, after the mutation and before the refresh. Skipped on a
            // throw (incl. conflicts); an autostash-conflict result (exit 0)
            // still moved, so nudging it is correct.
            deps.nudgeCommitCursor?.(direction === "up" ? -1 : 1);
            return result;
          },
          ctx.conflictInterceptor,
        )
        .finally(() => {
          moveBusyRef.current = false;
        });
    });

  const confirmAmendInto = (target: Commit) => {
    if (deps.stagedCount() === 0) {
      ctx.showNotice("nothing staged — stage the changes to amend first");
      return;
    }
    ctx.confirm(
      "Amend into commit?",
      `Meld staged changes into ${target.shortHash} "${target.subject}".`,
      () =>
        ctx.runAction(
          `amending into ${target.shortHash}`,
          `amended staged changes into ${target.shortHash}`,
          () => amendIntoCommit(ctx.repo.root, target.hash),
          (error) => {
            if (!ctx.conflictInterceptor(error)) {
              return false;
            }
            // The staged changes already left the index — they sit in the
            // temporary fixup! commit the paused rebase is replaying, and
            // aborting keeps that commit at HEAD. The generic conflict notice
            // would undersell what x does here.
            ctx.showNotice(
              "conflict — resolve, then C · x abort keeps your change as a fixup! commit",
            );
            return true;
          },
        ),
    );
  };

  /** lazygit's F: commit the staged changes as a fixup! targeting the
   *  selection. The commit persists until S consumes it — the success notice
   *  advertises that second half. */
  const confirmCreateFixup = (target: Commit) => {
    if (deps.stagedCount() === 0) {
      ctx.showNotice("nothing staged — stage the changes to fix up first");
      return;
    }
    ctx.confirm(
      "Create fixup commit?",
      // shortHash early (col ~28): the one-line modal truncates the tail, and
      // WHICH commit gets the fixup is the disclosure that must survive.
      `Commit staged as fixup! of ${target.shortHash} "${target.subject}".`,
      () =>
        ctx.runAction(
          `creating fixup for ${target.shortHash}`,
          `created fixup! for ${target.shortHash} — S squashes it in`,
          () => createFixupCommit(ctx.repo.root, target.hash),
        ),
    );
  };

  /** lazygit's S: autosquash every fixup!/squash!/amend! above (and onto) the
   *  selection. Confirmed — it rewrites the whole span in one rebase. */
  const confirmSquashFixups = (target: Commit) => {
    ctx.confirm(
      "Squash fixup commits?",
      // shortHash early: the one-line modal truncates the tail, and WHERE the
      // autosquash reaches down to is the part that must survive.
      `Meld every fixup!/squash!/amend! above ${target.shortHash} onto its target (rebase).`,
      () =>
        ctx.runAction(
          `squashing fixups above ${target.shortHash}`,
          `squashed fixups above ${target.shortHash}`,
          () => autosquashFixups(ctx.repo.root, target.hash),
          ctx.conflictInterceptor,
        ),
    );
  };

  const confirmRevert = (target: Commit) => {
    // A merge commit reverts against its first parent (-m 1), lazygit's rule.
    const isMerge = target.parents.length > 1;
    ctx.confirm(
      "Revert commit?",
      // Its own message with -m 1 FRONT-LOADED: the one-line modal truncates
      // the tail, and the flag disclosure is the part that must survive
      // (long-hash repos abbreviate past the default budget).
      isMerge
        ? `-m 1 revert of merge ${target.shortHash}: keeps the first-parent side.`
        : `Create a new commit reverting ${target.shortHash} "${target.subject}".`,
      () =>
        ctx.runAction(
          `reverting ${target.shortHash}`,
          `reverted ${target.shortHash}`,
          () => revertCommit(ctx.repo.root, target.hash, isMerge),
          ctx.conflictInterceptor,
        ),
    );
  };

  /** lazygit reverts the whole span (its revert is range-capable); a `t`
   *  under a highlight that only reverted the cursor would lie. */
  const confirmRevertRange = (targets: Commit[]) => {
    // -m 1 mid-range is a minefield (old git chokes on -m for non-merges, and
    // one flag would apply to EVERY sha in the single revert call): refuse.
    if (targets.some((commit) => commit.parents.length > 1)) {
      ctx.showNotice("range contains a merge — revert it alone");
      return;
    }
    ctx.confirm(
      "Revert commits?",
      `Create ${targets.length} new commits reverting ${spanLabel(targets)}, newest first.`,
      () => {
        deps.clearRange?.();
        return ctx.runAction(
          `reverting ${targets.length} commits`,
          `reverted ${targets.length} commits`,
          () =>
            revertCommits(
              ctx.repo.root,
              targets.map((commit) => commit.hash),
            ),
          ctx.conflictInterceptor,
        );
      },
    );
  };

  /**
   * Reset onto any commit-ish. Takes the two fields it uses rather than a whole
   * Commit, so a tag's peeled target passes straight in. Guards itself: every
   * caller needs the same gate.
   */
  const openResetMenu = (target: { hash: string; shortHash: string }) => {
    if (deps.activity() !== "normal") {
      ctx.showNotice("finish the current operation first (C continue · x abort)");
      return;
    }
    // A reset moves HEAD off the custom patch's anchor — same rule as
    // guardHistory (this menu self-gates, so the guard repeats here).
    if (deps.patchActive?.()) {
      ctx.showNotice("custom patch active — use ctrl+p (or reset it) first");
      return;
    }
    // Reset is single-target by nature; drop an active range so the menu
    // doesn't open under a highlight suggesting a multi-commit operation.
    deps.clearRange?.();
    const runReset = (mode: ResetMode) =>
      ctx.runAction(`resetting (${mode})`, `reset (${mode}) to ${target.shortHash}`, () =>
        resetToCommit(ctx.repo.root, target.hash, mode),
      );
    ctx.openModal({
      kind: "menu",
      title: `Reset ${deps.status()?.branch.head ?? "HEAD"} to ${target.shortHash}`,
      selectedIndex: 0,
      items: [
        { label: "soft", description: "keep changes staged" },
        { label: "mixed", description: "keep changes unstaged" },
        { label: "hard", description: "DISCARD all changes", danger: true },
      ],
      onPick: (index) => {
        ctx.closeModal();
        const mode: ResetMode = index === 0 ? "soft" : index === 1 ? "mixed" : "hard";
        if (mode === "hard") {
          ctx.confirm(
            "Hard reset?",
            `Permanently discard everything after ${target.shortHash}, including working-tree changes.`,
            () => runReset("hard"),
          );
          return;
        }
        void runReset(mode);
      },
    });
  };

  /** Detach HEAD at a commit-ish, behind the detach confirm. Shared by the
   *  commits-panel space and the reflog panel's space (both guardHistory-gated
   *  by their callers). */
  const confirmCheckoutCommit = (target: Commit) => {
    ctx.confirm("Checkout commit?", `Detach HEAD at ${target.shortHash} "${target.subject}".`, () =>
      ctx.runAction(`checking out ${target.shortHash}`, `detached at ${target.shortHash}`, () =>
        checkoutCommitDetached(ctx.repo.root, target.hash),
      ),
    );
  };

  /** Cherry-pick one commit (from the branch-log view) onto the current branch. */
  const cherryPickCommit = (target: Commit, currentBranch: string) => {
    guardHistory(() =>
      ctx.confirm(
        "Cherry-pick commit?",
        `Apply ${target.shortHash} "${target.subject}" onto ${currentBranch}.`,
        () =>
          ctx.runAction(
            `cherry-picking ${target.shortHash}`,
            `cherry-picked ${target.shortHash}`,
            () => cherryPick(ctx.repo.root, target.hash),
            ctx.conflictInterceptor,
          ),
      ),
    );
  };

  /**
   * lazygit's `a` amendAttribute menu (local_commits_controller.go @080da5c):
   * reset author / set author / add co-author, on the cursor commit or the
   * active range. Non-HEAD spans run one edit-stop rebase per GenericAmend;
   * author-only amends can't conflict (no tree changes).
   */
  const openAmendAttributeMenu = () => {
    const range = activeRange();
    const targets = range ?? (deps.selectedCommit() ? [deps.selectedCommit()!] : []);
    if (targets.length === 0) {
      return;
    }
    const span = targets.map((commit) => ({
      sha: commit.hash,
      isHead: deps.isHeadCommit?.(commit.hash) ?? false,
    }));
    const headOnly = span.length === 1 && span[0]!.isHead;
    // A non-HEAD merge commit would be FLATTENED by the edit-stop rebase —
    // refuse the whole span (the range-delete idiom). HEAD alone amends in
    // place, so a merge there is fine.
    const merge = targets.find((commit) => commit.parents.length > 1);
    if (merge && !headOnly) {
      ctx.showNotice(`${merge.shortHash} is a merge — cannot rewrite its author via rebase`);
      return;
    }
    const label = targets.length === 1 ? targets[0]!.shortHash : `${targets.length} commits`;
    const run = (change: AuthorChange, what: string) => {
      deps.clearRange?.();
      void ctx.runAction(
        `amending author on ${label}`,
        `${what} on ${label}`,
        () => rewriteAuthors(ctx.repo.root, span, change),
        ctx.conflictInterceptor,
      );
    };
    const promptAuthor = (title: string, then: (author: string) => void) => {
      ctx.openModal({
        kind: "input",
        title,
        placeholder: "Name <email>",
        initial: "",
        onSubmit: (value) => {
          ctx.closeModal();
          const author = value.trim();
          if (author !== "") {
            then(author);
          }
        },
      });
    };
    ctx.openModal({
      kind: "menu",
      title: `Amend attribute — ${label}`,
      selectedIndex: 0,
      items: [
        // git semantics, said up front: reset also moves the author DATE.
        { label: "reset author", description: "to you, incl. author date" },
        // A non-"Name <email>" value is git's author SEARCH over history
        // (--author=nik matches an existing author) — lazygit-inherited.
        { label: "set author", description: "Name <email>, or a search" },
        { label: "add co-author", description: "Co-authored-by trailer" },
      ],
      onPick: (index) => {
        ctx.closeModal();
        if (index === 0) {
          run({ kind: "reset" }, "reset author");
        } else if (index === 1) {
          promptAuthor(`Set author on ${label}`, (author) =>
            run({ kind: "set", author }, "set author"),
          );
        } else if (index === 2) {
          promptAuthor(`Add co-author on ${label}`, (author) =>
            run({ kind: "coauthor", author }, "added co-author"),
          );
        }
      },
    });
  };

  /**
   * lazygit's `y` copyMenu on a single commit: pick which attribute of the
   * commit lands on the clipboard. sha/subject read the loaded Commit;
   * author/message need `git show -s` (loadCommitDetails); diff is the raw
   * patch text; url is origin's forge page. Every copy checks the OSC 52
   * budget — copyToClipboard returns false when the payload is too large.
   */
  const openYankMenu = (target: Commit) => {
    const copyText = (text: string, ok: string) => {
      if (!copyToClipboard(text)) {
        ctx.showNotice("too long to copy");
        return;
      }
      ctx.showNotice(ok);
    };
    const copyDetail = (pick: (details: CommitDetails) => string, ok: string) => {
      ctx.closeModal();
      void (async () => {
        try {
          const details = await loadCommitDetails(ctx.repo.root, target.hash);
          copyText(pick(details), ok);
        } catch (error) {
          ctx.reportError(error);
        }
      })();
    };
    ctx.openModal({
      kind: "menu",
      title: `Yank from ${target.shortHash}`,
      selectedIndex: 0,
      items: [
        { label: "sha" },
        { label: "subject" },
        { label: "author" },
        { label: "full message" },
        { label: "diff" },
        { label: "url" },
      ],
      onPick: (index) => {
        if (index === 0) {
          ctx.closeModal();
          copyText(target.hash, `yanked ${target.shortHash}`);
        } else if (index === 1) {
          ctx.closeModal();
          copyText(target.subject, "yanked subject");
        } else if (index === 2) {
          copyDetail((details) => `${details.author} <${details.email}>`, "yanked author");
        } else if (index === 3) {
          copyDetail((details) => details.body, "yanked message");
        } else if (index === 4) {
          ctx.closeModal();
          void (async () => {
            try {
              const patch = await loadCommitPatchText(ctx.repo.root, target.hash);
              // git show emits no combined diff for a merge without -m/-c —
              // copying "" would claim a yank that pastes nothing.
              if (patch === "") {
                ctx.showNotice("no diff to copy");
                return;
              }
              if (!copyToClipboard(patch)) {
                ctx.showNotice("diff too large to copy");
                return;
              }
              ctx.showNotice("yanked diff");
            } catch (error) {
              ctx.reportError(error);
            }
          })();
        } else {
          ctx.closeModal();
          const result = resolveOriginService(deps.remotes?.() ?? [], deps.services?.());
          if (!result.ok) {
            ctx.showNotice(
              result.reason === "no-remote"
                ? "no remote — nothing to copy"
                : "unsupported git host",
            );
            return;
          }
          copyText(commitUrl(result.service, target.hash), "yanked url");
        }
      },
    });
  };

  const handlers: BindingHandlers = {
    "commits.amendAttribute": () =>
      guardHistory(() => {
        // Spans cursor..HEAD via isHeadCommit (panel row 0), and the reset-author
        // path amends HEAD in place — a path-filtered list is non-contiguous, so
        // both would target a hidden/wrong commit. Refuse, like the sibling verbs.
        if (filterGate()) {
          return;
        }
        openAmendAttributeMenu();
      }),
    "commits.amendInto": () =>
      guardHistory(() => {
        if (filterGate()) {
          return;
        }
        const target = deps.selectedCommit();
        if (target) {
          confirmAmendInto(target);
        }
      }),
    "commits.reword": () =>
      guardHistory(() => {
        const target = deps.selectedCommit();
        if (target) {
          void deps.openRewordModal(target);
        }
      }),
    "commits.moveUp": () => moveSelected("up"),
    "commits.moveDown": () => moveSelected("down"),
    "commits.squash": () =>
      guardHistory(() => {
        if (filterGate()) {
          return;
        }
        const range = activeRange();
        if (range) {
          confirmSquashRange(range, "squash");
          return;
        }
        const target = deps.selectedCommit();
        if (target) {
          squashSelected(target, "squash");
        }
      }),
    "commits.fixup": () =>
      guardHistory(() => {
        if (filterGate()) {
          return;
        }
        const range = activeRange();
        if (range) {
          confirmSquashRange(range, "fixup");
          return;
        }
        const target = deps.selectedCommit();
        if (target) {
          squashSelected(target, "fixup");
        }
      }),
    // Single-target by nature (like reset): an active range is dropped so the
    // confirm never opens under a highlight suggesting a multi-commit verb.
    "commits.createFixup": () =>
      guardHistory(() => {
        deps.clearRange?.();
        const target = deps.selectedCommit();
        if (target) {
          confirmCreateFixup(target);
        }
      }),
    "commits.squashFixups": () =>
      guardHistory(() => {
        if (filterGate()) {
          return;
        }
        deps.clearRange?.();
        const target = deps.selectedCommit();
        if (target) {
          confirmSquashFixups(target);
        }
      }),
    "commits.drop": () =>
      guardHistory(() => {
        const range = activeRange();
        if (range) {
          confirmDropRange(range);
          return;
        }
        const target = deps.selectedCommit();
        if (target) {
          confirmDrop(target);
        }
      }),
    "commits.revert": () =>
      guardHistory(() => {
        const range = activeRange();
        if (range) {
          confirmRevertRange(range);
          return;
        }
        const target = deps.selectedCommit();
        if (target) {
          confirmRevert(target);
        }
      }),
    // lazygit's commits-panel space: check the commit out, detaching HEAD.
    "commits.checkout": () =>
      guardHistory(() => {
        const target = deps.selectedCommit();
        if (target) {
          confirmCheckoutCommit(target);
        }
      }),
    // lazygit's reflog space: check the entry's commit out, detaching HEAD.
    "reflog.checkout": () =>
      guardHistory(() => {
        const target = deps.selectedReflogCommit?.();
        if (target) {
          confirmCheckoutCommit(target);
        }
      }),
    // openResetMenu guards itself, exactly like commits.reset.
    "reflog.reset": () => {
      const target = deps.selectedReflogCommit?.();
      if (target) {
        openResetMenu(target);
      }
    },
    "commits.yank": () => {
      // Through activeRange so a one-row range collapses (anchor cleared)
      // exactly like every other range verb.
      const range = activeRange();
      if (range) {
        // Newline-joined, panel order — pasteable into `git rebase`/scripts.
        // A false return means nothing was written (over the OSC 52 budget);
        // the range path is the one that can plausibly get there.
        if (!copyToClipboard(range.map((commit) => commit.hash).join("\n"))) {
          ctx.showNotice("too many shas to copy");
          return;
        }
        ctx.showNotice(`yanked ${range.length} shas`);
        return;
      }
      const target = deps.selectedCommit();
      if (target) {
        openYankMenu(target);
      }
    },
    // openResetMenu guards itself.
    "commits.reset": () => {
      const target = deps.selectedCommit();
      if (target) {
        openResetMenu(target);
      }
    },
    // lazygit's commits `o`: open the commit's web page (forge from origin).
    "commits.openInBrowser": () => {
      const target = deps.selectedCommit();
      if (!target) {
        return;
      }
      const result = resolveOriginService(deps.remotes?.() ?? [], deps.services?.());
      if (!result.ok) {
        ctx.showNotice(
          result.reason === "no-remote" ? "no remote — nothing to open" : "unsupported git host",
        );
        return;
      }
      const command = openUrlCommand(commitUrl(result.service, target.hash));
      if (!command) {
        ctx.showNotice("cannot open — not a web url");
        return;
      }
      // Fire-and-forget like files.open: reports only spawn failure.
      void deps.runExternal?.(command, { suspend: false });
    },
  };

  return { handlers, cherryPickCommit, openResetMenu };
}
