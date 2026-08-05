import { logAction } from "../../core/cmdlog";
import { GitError } from "../../core/gitRunner";
import { hasSquashMessage } from "../../core/repo";
import { openUrlCommand } from "../../core/editor";
import type { GithubPullRequest } from "../../core/github";
import {
  type ServiceInfo,
  pullRequestCreateUrl,
  resolveOriginService,
} from "../../core/hostingService";
import { previousBranchName } from "../../core/worktrees";
import {
  type BaseBranch,
  countCommitsAbove,
  detectBaseBranch,
  findBaseBranch,
  isAncestorOfHead,
  type PushTarget,
  readPushTarget,
} from "../../core/branches";
import { planBranchRebase, type PlanCommit } from "../../core/rebase";
import {
  checkoutBranch,
  checkoutPreviousBranch,
  createBranch,
  deleteBranch,
  fastForwardBranch,
  forceCheckoutBranch,
  isBranchMerged,
  isForceableRejection,
  mergeBranch,
  type MergeVariant,
  moveCommitsToNewBranchOffBase,
  moveCommitsToNewBranchStacked,
  pull,
  push,
  type PushOptions,
  pushesToCurrentByDefault,
  rebaseBranch,
  renameBranch,
  renameStash,
  setUpstream,
  stashApply,
  stashDrop,
  stashDropMany,
  stashPop,
  unsetUpstream,
} from "../../core/mutations";
import type { PullMode } from "../../core/config";
import type {
  Branch,
  Remote,
  RepoActivity,
  StashEntry,
  StatusModel,
  Tag,
  Worktree,
} from "../../core/types";
import type { MenuItem } from "../components/Modals";
import { copyToClipboard } from "../lib/clipboard";
import type { BindingHandlers, ControllerContext } from "./context";
import { pickRemote, suggestedRemote } from "./remotePicker";

/** Branches-panel actions plus remotes (pull/push/fetch). */
export function useBranchActions(
  ctx: ControllerContext,
  deps: {
    selectedBranch: () => Branch | undefined;
    /** Range selection (panel order); null = none active. */
    selectedRangeBranches?: () => Branch[] | null;
    /** Drop the active range (called when a range verb actually runs). */
    clearRange?: () => void;
    status: () => StatusModel | null;
    activity: () => RepoActivity;
    /** True while a custom patch is being built (blocks history rewrites). */
    patchActive?: () => boolean;
    /** The OTHER worktree holding this branch checked out, if any — gates
     *  checkout (incl. `-`), delete, and fast-forward (lazygit's
     *  CheckedOutByOtherWorktree). Takes a NAME: the `-` path only has one. */
    otherWorktree?: (branchName: string) => Worktree | undefined;
    /** The worktree controller's guarded switch — checkout of a held branch
     *  offers it (lazygit's promptToCheckoutWorktree). */
    switchToWorktree?: (worktree: Worktree) => void;
    /** All local branches — the PR-options menu needs the checked-out row to
     *  offer "current → selected". */
    branches?: () => Branch[];
    /** Remotes, for resolving origin's URL (the forge browser/PR verbs) and the
     *  checkout-by-name corpus (their tracking branches as "<remote>/<name>"). */
    remotes?: () => Remote[];
    /** Tags, for the checkout-by-name corpus (`c`). */
    tags?: () => Tag[];
    /** Custom forge-host config (config.json `services`). */
    services?: () => Record<string, string> | undefined;
    /** Live pull mode (settings ref) — read at keypress time. */
    pullMode?: () => PullMode;
    /** Live force-push setting (lazygit's git.disableForcePushing). */
    disableForcePushing?: () => boolean;
    /** Fire-and-forget OS command runner (opening a URL in the browser). */
    runExternal?: (command: string, options: { suspend: boolean }) => Promise<void>;
    /** branch name → its GitHub PR (feature 2): powers G-open and lets copy
     *  prefer the real PR url over the compare url. */
    prMap?: () => Map<string, GithubPullRequest>;
    /** Hand a prebuilt range to the rebase-plan editor — the menu's interactive
     *  item. Cross-domain (planCtl lives in the shell), wired in App.tsx like
     *  staging.commit. */
    enterPlanWithRange?: (range: { baseArgs: string[]; commits: PlanCommit[] }) => void;
    /** The rebase-base mark (B): getters read at keypress time so the r menu
     *  sees the current mark, and reset() clears it after a clean marked rebase.
     *  Absent = the mark feature is not wired (older call sites / tests). */
    rebaseMark?: {
      hash: () => string | null;
      shortHash: () => string | null;
      reset: () => void;
    };
  },
) {
  // Same gate as the commits panel's guardHistory: starting a merge, rebase,
  // or pull while another operation is paused would fail — and the failure
  // would be MASKED by conflictInterceptor (a GitError while markers exist
  // reads as "the conflict"), lying to the user about what happened.
  const guardOperation = (action: () => void) => {
    if (deps.activity() !== "normal") {
      ctx.showNotice("finish the current operation first (m for options)");
      return;
    }
    // Merges/rebases/pulls rewrite what a custom patch is anchored to.
    if (deps.patchActive?.()) {
      ctx.showNotice("custom patch active — use ctrl+p (or reset it) first");
      return;
    }
    action();
  };
  // The worktree-interception + checkout shared by space-checkout and the `c`
  // by-name flow's local-branch match. lazygit's promptToCheckoutWorktree: the
  // branch lives in another worktree, so offer to switch the session there
  // instead of checking out (git's own error for a bare attempt is a raw
  // "already used by worktree"). A missing dir keeps the plain refusal —
  // nothing to enter.
  const checkoutLocalBranch = (name: string) => {
    const worktree = deps.otherWorktree?.(name);
    if (worktree) {
      if (worktree.pathMissing || !deps.switchToWorktree) {
        ctx.showNotice(`checked out in worktree ${worktree.name}`);
        return;
      }
      const switchTo = deps.switchToWorktree;
      ctx.confirm(
        "Switch worktree?",
        `${name} is checked out in worktree ${worktree.name} — switch there?`,
        () => switchTo(worktree),
      );
      return;
    }
    void ctx.runAction(`checking out ${name}`, `checked out ${name}`, () =>
      checkoutBranch(ctx.repo.root, name),
    );
  };

  const checkoutSelected = (branch: Branch) => {
    if (branch.isHead) {
      ctx.showNotice(branch.detached ? "already on this detached HEAD" : "already on that branch");
      return;
    }
    checkoutLocalBranch(branch.name);
  };

  // `c`: type a branch/tag/ref name. Corpus = local branches (real rows only)
  // then remotes' tracking branches as "<remote>/<name>" then tags — each group
  // already recency-sorted upstream, so the order is preserved. A value that
  // exactly names a local branch reuses the space-checkout path (worktree
  // interception intact); anything else goes to git's DWIM (remote → tracking
  // branch, tag/sha → detached), whose errors surface as the usual ✗ line.
  const openCheckoutByName = () => {
    const locals = (deps.branches?.() ?? []).filter((branch) => !branch.detached && !branch.unborn);
    const remoteRefs = (deps.remotes?.() ?? []).flatMap((remote) =>
      remote.branches.map((remoteBranch) => `${remote.name}/${remoteBranch.name}`),
    );
    const suggestions = [
      ...locals.map((branch) => branch.name),
      ...remoteRefs,
      ...(deps.tags?.() ?? []).map((tag) => tag.name),
    ];
    ctx.openModal({
      kind: "typeahead",
      title: "Checkout",
      placeholder: "branch, tag, or ref",
      suggestions,
      onSubmit: (value) => {
        ctx.closeModal();
        const target = value.trim();
        if (target === "") {
          return;
        }
        const local = locals.find((branch) => branch.name === target);
        if (local) {
          if (local.isHead) {
            ctx.showNotice(`already on ${target}`);
            return;
          }
          checkoutLocalBranch(target);
          return;
        }
        void ctx.runAction(`checking out ${target}`, `checked out ${target}`, () =>
          checkoutBranch(ctx.repo.root, target),
        );
      },
    });
  };

  // `F`: force-checkout the selected branch, DISCARDING local changes. The
  // confirm is opened directly (not ctx.confirm) to set requireYes — a double
  // Enter must not blow through a change-losing checkout (the discard-menu
  // precedent). Synthetic rows and the current branch refuse up front.
  const confirmForceCheckout = (branch: Branch) => {
    if (branch.detached || branch.unborn) {
      ctx.showNotice("not a branch — nothing to check out");
      return;
    }
    if (branch.isHead) {
      ctx.showNotice("already checked out — D discards changes");
      return;
    }
    ctx.openModal({
      kind: "confirm",
      title: "Force checkout?",
      // Fits ConfirmModal's single message line (56-wide frame) for typical
      // branch names — the long form truncated mid-word.
      message: `Check out ${branch.name}, discarding ALL local changes?`,
      requireYes: true,
      action: () =>
        ctx.runAction(`force checking out ${branch.name}`, `checked out ${branch.name}`, () =>
          forceCheckoutBranch(ctx.repo.root, branch.name),
        ),
    });
  };

  /** The modal half: prompt for a name, create the branch off `base` (any
   *  commit-ish). No unborn guard — the caller resolves `base` to a real rev
   *  (a reflog entry always is one). */
  const openNewBranchAt = (base: string) => {
    ctx.openModal({
      kind: "input",
      title: `New branch off ${base}`,
      placeholder: "branch name",
      initial: "",
      onSubmit: (name) => {
        ctx.closeModal();
        void ctx.runAction(`creating ${name}`, `switched to new branch ${name}`, () =>
          createBranch(ctx.repo.root, name, base),
        );
      },
    });
  };

  const openNewBranchModal = (from: Branch | undefined) => {
    // The unborn stand-in's name is not a rev: `checkout -b x <name>` would
    // surface a raw "not a valid object name" instead of anything actionable.
    if (from?.unborn) {
      ctx.showNotice("no commits yet — nothing to branch from");
      return;
    }
    const status = deps.status();
    // On a detached HEAD the porcelain head field is the literal "(detached)",
    // which is not a revision — branch from HEAD itself instead.
    const base = from?.name ?? (status && !status.branch.detached ? status.branch.head : "HEAD");
    openNewBranchAt(base);
  };

  const confirmDelete = (branch: Branch) => {
    if (branch.isHead) {
      ctx.showNotice(
        branch.detached
          ? "not a branch — nothing to delete"
          : "cannot delete the checked-out branch",
      );
      return;
    }
    const worktree = deps.otherWorktree?.(branch.name);
    if (worktree) {
      // git refuses this anyway ("used by worktree"); saying it up front
      // beats surfacing the ✗ after two confirms.
      ctx.showNotice(`cannot delete — checked out in worktree ${worktree.name}`);
      return;
    }
    ctx.confirm("Delete branch?", `Delete ${branch.name} (asks again if unmerged).`, async () => {
      // merge-base --is-ancestor is the locale-independent "is it merged?"
      // signal; never sniff git's translated "not fully merged" prose.
      if (!(await isBranchMerged(ctx.repo.root, branch.name))) {
        ctx.confirm(
          "Branch not fully merged",
          `Force delete ${branch.name}? Its unmerged commits will be lost.`,
          () =>
            ctx.runAction(`force deleting ${branch.name}`, `deleted ${branch.name}`, () =>
              deleteBranch(ctx.repo.root, branch.name, { force: true }),
            ),
        );
        return;
      }
      await ctx.runAction(`deleting ${branch.name}`, `deleted ${branch.name}`, () =>
        deleteBranch(ctx.repo.root, branch.name),
      );
    });
  };

  /** Delete a whole span of branches: one confirm (naming the unmerged ones,
   *  which get -D) and one serialized action. HEAD/synthetic rows refuse the
   *  span outright — silently skipping them would delete a DIFFERENT set than
   *  the highlight shows. */
  const confirmDeleteRange = async (targets: Branch[]) => {
    if (targets.some((branch) => branch.isHead || branch.detached || branch.unborn)) {
      ctx.showNotice("range includes the checked-out row — shrink the selection");
      return;
    }
    // Same whole-span refusal as the HEAD row: silently skipping a
    // worktree-held branch would delete a DIFFERENT set than the highlight.
    const held = targets.find((branch) => deps.otherWorktree?.(branch.name));
    if (held) {
      ctx.showNotice(
        `range includes ${held.name} (checked out in a worktree) — shrink the selection`,
      );
      return;
    }
    const merged = await Promise.all(
      targets.map((branch) => isBranchMerged(ctx.repo.root, branch.name)),
    );
    const unmergedNames = targets.filter((_, index) => !merged[index]).map((b) => b.name);
    // Name a few, count the rest — a long span must not overflow the modal.
    const named =
      unmergedNames.length > 3
        ? `${unmergedNames.slice(0, 3).join(", ")} +${unmergedNames.length - 3} more`
        : unmergedNames.join(", ");
    ctx.confirm(
      "Delete branches?",
      unmergedNames.length === 0
        ? `Delete ${targets.length} branches.`
        : `Delete ${targets.length} branches — ${named} ${
            unmergedNames.length === 1 ? "is" : "are"
          } NOT fully merged and will lose commits.`,
      () => {
        deps.clearRange?.();
        return ctx.runAction(
          `deleting ${targets.length} branches`,
          `deleted ${targets.length} branches`,
          async () => {
            for (const [index, branch] of targets.entries()) {
              await deleteBranch(ctx.repo.root, branch.name, { force: !merged[index] });
            }
          },
        );
      },
    );
  };

  const openRenameModal = (branch: Branch) => {
    // The detached stand-in is not a ref: `git branch -m <sha>` would just fail.
    if (branch.detached) {
      ctx.showNotice("not a branch — nothing to rename");
      return;
    }
    ctx.openModal({
      kind: "input",
      title: `Rename ${branch.name}`,
      placeholder: "new name",
      initial: branch.name,
      onSubmit: (name) => {
        ctx.closeModal();
        if (name === branch.name) {
          return;
        }
        void ctx.runAction(`renaming to ${name}`, `renamed to ${name}`, () =>
          renameBranch(ctx.repo.root, branch.name, name),
        );
      },
    });
  };

  // lazygit's merge menu (regular / non-fast-forward / squash) replaces the
  // old bare confirm — the pick IS the confirmation (the reset-menu idiom).
  const openMergeMenu = (branch: Branch) => {
    if (branch.isHead) {
      ctx.showNotice("cannot merge a branch into itself");
      return;
    }
    const current = deps.status()?.branch.head ?? "HEAD";
    const variants: MergeVariant[] = ["default", "no-ff", "squash"];
    ctx.openModal({
      kind: "menu",
      title: `Merge ${branch.name} into ${current}`,
      selectedIndex: 0,
      items: [
        { label: "merge", description: "git's default (merge.ff applies)" },
        { label: "merge --no-ff", description: "always create a merge commit" },
        { label: "squash merge", description: "stage the changes; you commit" },
      ],
      onPick: (index) => {
        ctx.closeModal();
        const variant = variants[index] ?? "default";
        void ctx.runAction(
          `merging ${branch.name}`,
          variant === "squash"
            ? `squash-merged ${branch.name} — staged, commit when ready`
            : `merged ${branch.name} into ${current}`,
          () => mergeBranch(ctx.repo.root, branch.name, variant),
          // A conflicted SQUASH merge leaves no MERGE_HEAD (see mergeBranch),
          // so the generic interceptor would miss it — key on ITS marker.
          variant === "squash"
            ? (error) => {
                if (error instanceof GitError && hasSquashMessage(ctx.repo.gitDir)) {
                  ctx.showNotice("squash conflict — resolve files, stage, then commit");
                  return true;
                }
                return false;
              }
            : ctx.conflictInterceptor,
        );
      },
    });
  };

  // A full refname to a display name: refs/heads/main → main,
  // refs/remotes/origin/main → origin/main. The short form is what notices show
  // and what the "already the base branch" guard compares against branch.name.
  const shortenRef = (ref: string): string =>
    ref.replace(/^refs\/heads\//, "").replace(/^refs\/remotes\//, "");

  // Replay the current branch onto `ontoRef` (the menu's simple item, and item
  // 3 with the detected base). `ontoLabel` is the short display name; `ontoRef`
  // is the git argument (a full refname for the detected base). When `fromBase`
  // is set (a rebase-base mark), only the range ABOVE it moves (`--onto`), the
  // notices carry that count, and the mark clears on a clean landing. The no-op
  // guard is plumbing (merge-base --is-ancestor), never sniffed "up to date"
  // prose — and is SKIPPED when marked (moving a range onto an ancestor is the
  // feature's headline use case).
  const runSimpleRebase = (
    current: string,
    ontoRef: string,
    ontoLabel: string,
    fromBase?: { hash: string; shortHash: string },
  ) => {
    void (async () => {
      if (!fromBase && (await isBranchMerged(ctx.repo.root, ontoRef))) {
        ctx.showNotice(`already up to date with ${ontoLabel}`);
        return;
      }
      const count = fromBase ? await countCommitsAbove(ctx.repo.root, fromBase.hash) : 0;
      // A mark that has become HEAD (count 0 — e.g. the range above it was
      // reset away after marking) transplants an EMPTY range: git turns a bare
      // `--onto <target> <mark>` into a reset of the branch pointer onto the
      // target, silently dropping the branch's tip. Refuse it, exactly as
      // planBranchRebase refuses the empty range on the interactive path.
      if (fromBase && count === 0) {
        ctx.showNotice(`nothing above ${fromBase.shortHash} to rebase`);
        return;
      }
      const label = fromBase
        ? `${plural(count)} above ${fromBase.shortHash} onto ${ontoLabel}`
        : `${current} onto ${ontoLabel}`;
      // git exits 0 → the range moved (an autostash-reapply conflict still
      // leaves it rebased); a REPLAY conflict throws, so `landed` stays false
      // and the mark is kept for the retry (the cherry-buffer flag idiom).
      let landed = false;
      await ctx.runAction(
        `rebasing ${label}`,
        `rebased ${label}`,
        async () => {
          await rebaseBranch(ctx.repo.root, ontoRef, fromBase?.hash);
          landed = true;
        },
        ctx.conflictInterceptor,
      );
      if (fromBase && landed) {
        deps.rebaseMark?.reset();
      }
    })();
  };

  // lazygit's rebase menu (RebaseOntoRef): the pick EXECUTES directly, no second
  // confirm — the menu IS the deliberate step (the merge-menu precedent). A
  // rebase-base mark swaps the title to the `from <shortHash>` form and passes
  // fromBase to each item, transplanting only the range above the mark.
  const openRebaseMenu = async (branch: Branch) => {
    if (branch.isHead) {
      ctx.showNotice("cannot rebase onto the checked-out branch");
      return;
    }
    const status = deps.status();
    // Null status (still loading) blocks too: "unknown" must not fall through
    // to rebasing a literal HEAD past the detached guard.
    if (!status || status.branch.detached) {
      ctx.showNotice("no branch to rebase (detached HEAD)");
      return;
    }
    const current = status.branch.head;
    // The mark, validated BEFORE the menu opens: a commit rewritten off this
    // branch (no longer an ancestor of HEAD) is stale — clear it and open
    // unmarked so a `--onto <gone-sha>` can never run.
    const markHash = deps.rebaseMark?.hash() ?? null;
    const markShort = deps.rebaseMark?.shortHash() ?? null;
    let mark: { hash: string; shortHash: string } | null = null;
    if (markHash && markShort) {
      if (await isAncestorOfHead(ctx.repo.root, markHash)) {
        mark = { hash: markHash, shortHash: markShort };
      } else {
        ctx.showNotice("marked commit is gone from this branch — mark cleared");
        deps.rebaseMark?.reset();
      }
    }
    // Cheap local reads (rev-parse/merge-base/for-each-ref) — the full refname
    // of the repo's base branch, or null when none of the conventional names
    // resolve on this history.
    const base = await detectBaseBranch(ctx.repo.root);
    const baseShort = base ? shortenRef(base) : null;
    // Disable item 3 when there is no base, or when the SELECTED branch already
    // IS the base (rebasing onto itself is the no-op item 1 already guards).
    const baseDisabled =
      base === null
        ? "could not determine base branch"
        : baseShort === branch.name
          ? `${branch.name} is the base branch`
          : undefined;

    ctx.openModal({
      kind: "menu",
      title: mark
        ? `Rebase ${current} from ${mark.shortHash}`
        : `Rebase ${current} onto ${branch.name}`,
      selectedIndex: 0,
      items: [
        { label: "rebase", description: `replay ${current}'s commits on top of ${branch.name}` },
        { label: "interactive rebase", description: "edit the todo before it runs" },
        {
          label: baseShort ? `rebase onto base branch (${baseShort})` : "rebase onto base branch",
          description: "rebase onto the detected base branch",
          disabled: baseDisabled,
        },
      ],
      onPick: (index) => {
        // The disabled gate lives here so a mouse pick is refused exactly like
        // enter — both fire this closure. Keep the menu open on a disabled row.
        if (index === 2 && baseDisabled) {
          ctx.showNotice(baseDisabled);
          return;
        }
        ctx.closeModal();
        if (index === 0) {
          runSimpleRebase(current, branch.name, branch.name, mark ?? undefined);
        } else if (index === 1) {
          // The no-op merged check does NOT apply: editing an already-contained
          // range is legitimate. The plan editor lives in the shell.
          void (async () => {
            const range = await planBranchRebase(ctx.repo.root, branch.name, mark?.hash);
            if ("error" in range) {
              ctx.showNotice(range.error);
              return;
            }
            deps.enterPlanWithRange?.(range);
          })();
        } else if (base && baseShort) {
          runSimpleRebase(current, base, baseShort, mark ?? undefined);
        }
      },
    });
  };

  /**
   * `target` is the push destination resolved ONCE, at the keypress, and carried
   * through the retry — lazygit captures remoteBranchStoredLocally the same way,
   * and re-reading it mid-flow would let a retry answer a different question
   * than the offer the user accepted.
   */
  const runPush = (head: string, options: PushOptions, done: string, target: PushTarget | null) => {
    const forcing =
      options.force === true || (options.mode === "upstream" && options.forceWithLease === true);
    const destination =
      options.mode === "publishByConfig"
        ? "the remote"
        : `${options.remote}/${options.remoteBranch ?? head}`;
    void (async () => {
      ctx.showNotice(forcing ? `force pushing to ${destination}…` : `pushing to ${destination}…`);
      // Push bypasses runAction (it owns the rejection re-prompt flow), so
      // the command log's action line is written here.
      logAction(forcing ? "force pushing" : "pushing");
      try {
        await push(ctx.repo.root, head, options);
        ctx.showNotice(done);
      } catch (error) {
        // A hook decline or "stale info" also prints a `!` line, and no force
        // resolves either — offering one would promise a fix that cannot work.
        if (!forcing && isForceableRejection(error)) {
          // The tracking ref exists, so OUR copy is what is stale: forcing here
          // discards commits we have never seen. lazygit sends the user to
          // fetch instead of offering one.
          if (target?.trackingRefExists) {
            ctx.showNotice("✗ rejected — the remote has moved; fetch before pushing again");
            ctx.bumpRefresh();
            return;
          }
          if (deps.disableForcePushing?.()) {
            ctx.showNotice("✗ rejected — force pushing is disabled in settings");
            ctx.bumpRefresh();
            return;
          }
          // Nothing to lease against, so --force-with-lease could only fail
          // ("stale info") however the remote looks.
          ctx.confirm(
            "Overwrite the remote branch?",
            `${destination} has commits this branch does not.`,
            () => runPush(head, { ...options, force: true }, done, target),
          );
          return;
        }
        ctx.reportError(error);
      }
      ctx.bumpRefresh();
    })();
  };

  const publish = (head: string, remote: string, remoteBranch?: string) =>
    runPush(
      head,
      { mode: "publish", remote, remoteBranch },
      `published ${head} to ${remote}/${remoteBranch ?? head}`,
      null, // nothing published yet, so no tracking ref can exist
    );

  /** lazygit's prompt shape for naming both halves: "<remote> <branchname>". */
  const openPublishAsPrompt = (head: string, remotes: Remote[]) => {
    ctx.openModal({
      kind: "input",
      title: `Publish ${head} as`,
      placeholder: "<remote> <branch>",
      initial: `${suggestedRemote(remotes)} ${head}`,
      onSubmit: (value) => {
        ctx.closeModal();
        const parts = value.trim().split(/\s+/).filter(Boolean);
        if (parts.length !== 2) {
          ctx.showNotice("✗ expected '<remote> <branch>'");
          return;
        }
        publish(head, parts[0]!, parts[1]!);
      },
    });
  };

  const pushCurrent = () => {
    const branch = deps.status()?.branch;
    if (!branch || branch.detached) {
      ctx.showNotice("no branch to push (detached HEAD)");
      return;
    }
    const head = branch.head;
    void (async () => {
      // Asked of git rather than inferred from the branches list: it accounts
      // for pushRemote/push.default (a triangular setup pushes somewhere the
      // upstream never names) and reports whether a lease has a ref to read.
      const target = branch.upstream ? await readPushTarget(ctx.repo.root, head) : null;
      if (target) {
        const options: PushOptions = {
          mode: "upstream",
          remote: target.remote,
          remoteBranch: target.remoteBranch,
        };
        const done = `pushed ${head} to ${target.remote}/${target.remoteBranch}`;
        // Known behind before we even try: ask up front rather than spend a
        // round trip to be told (lazygit's requestToForcePush). Only meaningful
        // with a tracking ref, which is also what makes the lease enforceable.
        if (target.behind > 0 && target.trackingRefExists) {
          if (deps.disableForcePushing?.()) {
            // lazygit refuses the push outright here rather than sending a
            // doomed one; the rejection would say nothing this does not.
            ctx.showNotice(`✗ ${head} is behind — force pushing is disabled in settings`);
            return;
          }
          ctx.confirm(
            "Force push with lease?",
            `${head} is behind ${target.remote}/${target.remoteBranch}.`,
            () => runPush(head, { ...options, forceWithLease: true }, done, target),
          );
          return;
        }
        runPush(head, options, done, target);
        return;
      }
      // push.default=current already answers "where?", so asking would override
      // a preference the user set deliberately.
      if (await pushesToCurrentByDefault(ctx.repo.root)) {
        runPush(head, { mode: "publishByConfig" }, `published ${head}`, null);
        return;
      }
      const remotes = deps.remotes?.() ?? [];
      pickRemote(
        ctx,
        remotes,
        `Publish ${head} to which remote?`,
        (remote) => publish(head, remote),
        {
          label: "publish as…",
          description: "different branch name",
          run: () => openPublishAsPrompt(head, remotes),
        },
      );
    })();
  };

  // Prompt semantics, not picker: a remote added this session is fetched before
  // its branches reach the corpus, and free text is the only way to name one.
  const openSetUpstreamPrompt = (branch: Branch) => {
    ctx.openModal({
      kind: "typeahead",
      title: `Set upstream of ${branch.name}`,
      placeholder: "remote/branch",
      suggestions: (deps.remotes?.() ?? []).flatMap((remote) =>
        remote.branches.map((remoteBranch) => `${remote.name}/${remoteBranch.name}`),
      ),
      onSubmit: (value) => {
        ctx.closeModal();
        const upstream = value.trim();
        if (upstream === "") {
          return;
        }
        // git ACCEPTS this and does nothing: exit 0, a stderr warning, and the
        // old upstream left in place — so without the refusal the success
        // notice would claim a tracking change that never happened.
        if (upstream === branch.name) {
          ctx.showNotice("a branch can't track itself");
          return;
        }
        void ctx.runAction(
          `setting upstream of ${branch.name}`,
          `${branch.name} tracks ${upstream}`,
          () => setUpstream(ctx.repo.root, branch.name, upstream),
        );
      },
    });
  };

  // lazygit's u, on the SELECTED branch. `unset` is omitted rather than
  // offered-and-failing when there is no upstream (openPrOptionsMenu's
  // precedent for state-dependent items).
  const openUpstreamMenu = (branch: Branch) => {
    if (branch.detached) {
      ctx.showNotice("not a branch — no upstream to set");
      return;
    }
    if (branch.unborn) {
      ctx.showNotice("no commit yet — nothing to track");
      return;
    }
    const items: MenuItem[] = [];
    const actions: Array<() => void> = [];
    const add = (label: string, description: string, run: () => void) => {
      items.push({ label, description });
      actions.push(run);
    };
    add(
      "set upstream",
      branch.upstream
        ? branch.track?.gone
          ? `gone — ${branch.upstream}`
          : `currently ${branch.upstream}`
        : "currently untracked",
      () => openSetUpstreamPrompt(branch),
    );
    if (branch.upstream) {
      add("unset upstream", `stop tracking ${branch.upstream}`, () => {
        void ctx.runAction(
          `unsetting upstream of ${branch.name}`,
          `${branch.name} tracks nothing`,
          () => unsetUpstream(ctx.repo.root, branch.name),
        );
      });
    }
    ctx.openModal({
      kind: "menu",
      title: `Upstream of ${branch.name}`,
      selectedIndex: 0,
      items,
      onPick: (index) => {
        ctx.closeModal();
        actions[index]?.();
      },
    });
  };

  // ── Forge browser/PR verbs (feature 1: URL derivation, no network) ──────
  // The forge is resolved from `origin` and the created PR targets origin's
  // repo with the head being the branch's upstream name — exactly lazygit's
  // simple `o` (it hardcodes origin too). Full triangular/fork support (a
  // target-REMOTE prompt) is lazygit's `O`-menu extra, deliberately deferred.
  const originService = (): ServiceInfo | null => {
    const result = resolveOriginService(deps.remotes?.() ?? [], deps.services?.());
    if (!result.ok) {
      ctx.showNotice(
        result.reason === "no-remote" ? "no remote — nothing to open" : "unsupported git host",
      );
      return null;
    }
    return result.service;
  };

  // The synthetic detached/unborn rows aren't branches (name is a sha/label, or
  // there's no commit) — refuse them up front like fastForward does, so the
  // verbs never surface a misleading "no upstream — push" for a non-branch.
  const branchIsReal = (branch: Branch): boolean => {
    if (branch.detached || branch.unborn) {
      ctx.showNotice("not a branch — nothing to open");
      return false;
    }
    return true;
  };

  // The branch's name ON THE REMOTE — a compare/PR URL needs the pushed name,
  // not the local one. upstream:short is "<remote>/<branch>"; remote names
  // can't contain "/" (git refuses them), so the first slash splits reliably.
  // No slash = a LOCAL tracking upstream (branch.<n>.remote = "."), which has
  // no remote branch to PR from → null (the callers then refuse).
  const upstreamBranchName = (branch: Branch): string | null => {
    if (!branch.upstream) {
      return null;
    }
    const slash = branch.upstream.indexOf("/");
    return slash === -1 ? null : branch.upstream.slice(slash + 1);
  };

  const openInBrowser = (url: string) => {
    const command = openUrlCommand(url);
    if (!command) {
      ctx.showNotice("cannot open — not a web url");
      return;
    }
    // Fire-and-forget like files.open: no queue slot, reports only spawn failure.
    void deps.runExternal?.(command, { suspend: false });
  };

  // Open the create-PR page for `from` → `to` (empty `to` = default branch).
  const openCreatePr = (from: string, to?: string) => {
    const service = originService();
    if (!service) {
      return;
    }
    openInBrowser(pullRequestCreateUrl(service, from, to));
  };

  const handleOpenPr = (branch: Branch) => {
    if (!branchIsReal(branch)) {
      return;
    }
    const from = upstreamBranchName(branch);
    if (from === null) {
      ctx.showNotice("no upstream — push the branch first");
      return;
    }
    openCreatePr(from);
  };

  const handleCopyPrUrl = (branch: Branch) => {
    if (!branchIsReal(branch)) {
      return;
    }
    // Prefer the real PR url when a PR exists (feature 2), else the compare url
    // (lazygit's getPullRequestURL order).
    const existing = deps.prMap?.().get(branch.name);
    if (existing) {
      ctx.showNotice(copyToClipboard(existing.url) ? "copied pr url" : "pr url too long to copy");
      return;
    }
    const from = upstreamBranchName(branch);
    if (from === null) {
      ctx.showNotice("no upstream — push the branch first");
      return;
    }
    const service = originService();
    if (!service) {
      return;
    }
    const url = pullRequestCreateUrl(service, from);
    ctx.showNotice(copyToClipboard(url) ? "copied pr url" : "pr url too long to copy");
  };

  // lazygit's G (OpenPullRequestInBrowser): open the EXISTING PR for this
  // branch. Only meaningful once the PR map is populated; refuses otherwise.
  const handleOpenPrInBrowser = (branch: Branch) => {
    const pr = deps.prMap?.().get(branch.name);
    if (!pr) {
      ctx.showNotice("no PR for this branch");
      return;
    }
    openInBrowser(pr.url);
  };

  // lazygit's viewPullRequestOptions menu, minus the target-REMOTE prompt
  // (origin-only, like the other verbs — a recorded divergence): current →
  // selected (when they differ), selected → default, selected → typed target.
  const openPrOptionsMenu = (selected: Branch) => {
    if (!branchIsReal(selected)) {
      return;
    }
    const head = deps.branches?.().find((branch) => branch.isHead);
    const items: MenuItem[] = [];
    const actions: Array<() => void> = [];
    const add = (label: string, run: () => void) => {
      items.push({ label });
      actions.push(run);
    };

    // A detached/unborn HEAD is not a PR source — skip the "current → selected"
    // item so the menu never offers a sha → branch line.
    if (head && !head.detached && !head.unborn && head.name !== selected.name) {
      const headFrom = upstreamBranchName(head);
      const selectedTo = upstreamBranchName(selected);
      add(`${head.name} → ${selected.name}`, () => {
        if (headFrom === null || selectedTo === null) {
          ctx.showNotice("both branches need an upstream — push them first");
          return;
        }
        openCreatePr(headFrom, selectedTo);
      });
    }

    const selectedFrom = upstreamBranchName(selected);
    add(`${selected.name} → default branch`, () => handleOpenPr(selected));
    add(`${selected.name} → target branch…`, () => {
      if (selectedFrom === null) {
        ctx.showNotice("no upstream — push the branch first");
        return;
      }
      ctx.openModal({
        kind: "input",
        title: `PR: ${selectedFrom} → target branch`,
        placeholder: "target branch name",
        initial: "",
        onSubmit: (value) => {
          ctx.closeModal();
          const target = value.trim();
          if (target !== "") {
            openCreatePr(selectedFrom, target);
          }
        },
      });
    });

    ctx.openModal({
      kind: "menu",
      title: "Create pull request",
      selectedIndex: 0,
      items,
      onPick: (index) => {
        ctx.closeModal();
        actions[index]?.();
      },
    });
  };

  // lazygit's N (moveCommitsToNewBranch): rescue commits made on the wrong
  // branch. Always the CHECKED-OUT branch (like pull/push), never the selected
  // row. The name prompt IS the deliberate step — no extra confirm after it.
  const plural = (count: number) => `${count} commit${count === 1 ? "" : "s"}`;

  const openMoveNamePrompt = (
    variant: "stacked" | "off-base",
    current: Branch,
    ahead: number,
    base?: BaseBranch,
  ) => {
    // Titles must fit the input modal's ~56-char inner width for typical branch
    // names — the "resets to <upstream>" tail is the load-bearing information
    // and must not be the part that truncates.
    const title =
      variant === "stacked"
        ? `move ${plural(ahead)} — ${current.name} resets to ${current.upstream}`
        : `${plural(ahead)} onto ${base!.shortName} — ${current.name} resets to ${current.upstream}`;
    ctx.openModal({
      kind: "input",
      title,
      placeholder: "branch name",
      initial: "",
      onSubmit: (value) => {
        ctx.closeModal();
        const name = value.trim();
        if (name === "") {
          return;
        }
        // done is resolved from the mutation's result (real moved count / new
        // name), the branches.previous pattern for a post-action message.
        let done = `moved commits to ${name}`;
        void ctx.runAction(
          "moving commits",
          done,
          async () => {
            const result =
              variant === "stacked"
                ? await moveCommitsToNewBranchStacked(ctx.repo.root, name)
                : await moveCommitsToNewBranchOffBase(ctx.repo.root, name, base!.ref);
            done = `moved ${plural(result.movedCount)} to ${result.newBranch}`;
          },
          undefined,
          () => done,
        );
      },
    });
  };

  // Gates read plumbing data (Branch.track from for-each-ref) only — no modal
  // ever opens for a doomed action. The mutations re-check, but gating first
  // keeps a terse notice instead of a name prompt the run would reject.
  const openMoveToNewBranch = () => {
    const current = deps.branches?.().find((branch) => branch.isHead);
    if (!current || current.detached || current.unborn) {
      ctx.showNotice("not on a branch — nothing to move");
      return;
    }
    const track = current.track;
    if (!current.upstream || track?.gone) {
      ctx.showNotice("no upstream — nothing is unpushed");
      return;
    }
    if ((track?.behind ?? 0) > 0) {
      ctx.showNotice("behind upstream — pull first");
      return;
    }
    const ahead = track?.ahead ?? 0;
    if (ahead === 0) {
      ctx.showNotice("no unpushed commits to move");
      return;
    }
    void (async () => {
      const base = await findBaseBranch(ctx.repo.root);
      // On the base itself (main/master) an "off base" replay is meaningless —
      // skip the menu and go straight to the stacked prompt.
      if (!base || base.shortName === current.name) {
        openMoveNamePrompt("stacked", current, ahead);
        return;
      }
      ctx.openModal({
        kind: "menu",
        title: "Move commits to new branch",
        selectedIndex: 0,
        // lazygit lists the off-base variant first — keep that order.
        items: [
          { label: `new branch from ${base.shortName}` },
          { label: `new branch stacked on ${current.name}` },
        ],
        onPick: (index) => {
          ctx.closeModal();
          if (index === 0) {
            openMoveNamePrompt("off-base", current, ahead, base);
          } else {
            openMoveNamePrompt("stacked", current, ahead);
          }
        },
      });
    })();
  };

  const handlers: BindingHandlers = {
    "branches.checkout": () => {
      const branch = deps.selectedBranch();
      if (branch) {
        checkoutSelected(branch);
      }
    },
    "branches.checkoutByName": () => openCheckoutByName(),
    "branches.setUpstream": () => {
      const branch = deps.selectedBranch();
      if (branch) {
        openUpstreamMenu(branch);
      }
    },
    "branches.forceCheckout": () => {
      const branch = deps.selectedBranch();
      if (branch) {
        confirmForceCheckout(branch);
      }
    },
    "branches.new": () => openNewBranchModal(deps.selectedBranch()),
    "branches.delete": () => {
      const range = deps.selectedRangeBranches?.() ?? null;
      if (range && range.length > 1) {
        void confirmDeleteRange(range);
        return;
      }
      if (range) {
        deps.clearRange?.(); // a one-row range collapses to the single path
      }
      const branch = deps.selectedBranch();
      if (branch) {
        confirmDelete(branch);
      }
    },
    "branches.rename": () => {
      const branch = deps.selectedBranch();
      if (branch) {
        openRenameModal(branch);
      }
    },
    "branches.merge": () =>
      guardOperation(() => {
        const branch = deps.selectedBranch();
        if (branch) {
          openMergeMenu(branch);
        }
      }),
    "branches.rebase": () =>
      guardOperation(() => {
        const branch = deps.selectedBranch();
        if (branch) {
          void openRebaseMenu(branch);
        }
      }),
    "branches.pull": () =>
      guardOperation(
        () =>
          void ctx.runAction(
            "pulling",
            "pulled",
            () => pull(ctx.repo.root, deps.pullMode?.() ?? "auto"),
            ctx.conflictInterceptor,
          ),
      ),
    "branches.push": () => pushCurrent(),
    "branches.moveToNewBranch": () => guardOperation(() => openMoveToNewBranch()),
    "branches.openPr": () => {
      const branch = deps.selectedBranch();
      if (branch) {
        handleOpenPr(branch);
      }
    },
    "branches.prOptions": () => {
      const branch = deps.selectedBranch();
      if (branch) {
        openPrOptionsMenu(branch);
      }
    },
    "branches.copyPrUrl": () => {
      const branch = deps.selectedBranch();
      if (branch) {
        handleCopyPrUrl(branch);
      }
    },
    "branches.openPrInBrowser": () => {
      const branch = deps.selectedBranch();
      if (branch) {
        handleOpenPrInBrowser(branch);
      }
    },
    // lazygit's -: like checkoutSelected, no operation guard — git itself
    // refuses a checkout mid-rebase and the error surfaces honestly.
    "branches.previous": () => {
      void (async () => {
        // Pre-resolve @{-1} for the worktree guard (a READ, so no queue slot);
        // null (no previous / detached previous) falls through to the mutation,
        // whose own fallback handles those cases.
        const previous = await previousBranchName(ctx.repo.root);
        const worktree = previous ? deps.otherWorktree?.(previous) : undefined;
        if (worktree) {
          ctx.showNotice(`checked out in worktree ${worktree.name}`);
          return;
        }
        let name = "previous branch";
        void ctx.runAction(
          "checking out previous branch",
          "checked out previous branch",
          async () => {
            name = await checkoutPreviousBranch(ctx.repo.root);
          },
          undefined,
          () => `checked out ${name}`,
        );
      })();
    },
    // lazygit's branches f: fast-forward WITHOUT checkout. All guards are
    // plumbing-data checks (Branch.track from for-each-ref) — never stderr.
    "branches.fastForward": () => {
      const branch = deps.selectedBranch();
      if (!branch) {
        return;
      }
      if (branch.detached || branch.unborn) {
        ctx.showNotice("not a branch — nothing to fast-forward");
        return;
      }
      if (!branch.upstream) {
        ctx.showNotice("no upstream to fast-forward from");
        return;
      }
      // Also covers lazygit's separate RemoteBranchStoredLocally guard: a
      // never-fetched upstream reports [gone] in %(upstream:track).
      if (branch.track?.gone) {
        ctx.showNotice("upstream is gone — nothing to fast-forward from");
        return;
      }
      if ((branch.track?.ahead ?? 0) > 0) {
        // Ahead (or diverged): a fast-forward is impossible by definition.
        ctx.showNotice(`${branch.name} has commits to push — not fast-forwardable`);
        return;
      }
      if ((branch.track?.behind ?? 0) === 0) {
        ctx.showNotice(`${branch.name} is already up to date`);
        return;
      }
      // The non-checked-out path runs `fetch refs/heads/…` which git refuses
      // for a branch checked out ANYWHERE — this retires the recorded batch-#2
      // delta (we used to key only on isHead and let git's raw error surface).
      const worktree = deps.otherWorktree?.(branch.name);
      if (worktree) {
        ctx.showNotice(`checked out in worktree ${worktree.name} — fast-forward it there`);
        return;
      }
      // upstream:short is "<remote>/<branch>"; remote names cannot contain
      // "/" (git refuses them), so the first slash splits reliably.
      const slash = branch.upstream.indexOf("/");
      const remote = branch.upstream.slice(0, slash);
      const remoteBranch = branch.upstream.slice(slash + 1);
      void ctx.runAction(
        `fast-forwarding ${branch.name}`,
        `fast-forwarded ${branch.name} to ${branch.upstream}`,
        () => fastForwardBranch(ctx.repo.root, branch, remote, remoteBranch),
      );
    },
  };

  // openNewBranchAt is returned for the reflog panel's `n` (shell-wired: it
  // passes the entry's sha as the base).
  return { handlers, openNewBranchAt };
}

/** Stash-panel actions. */
export function useStashActions(
  ctx: ControllerContext,
  deps: {
    selectedStash: () => StashEntry | undefined;
    /** Range selection (panel order); null = none active. */
    selectedRangeStashes?: () => StashEntry[] | null;
    /** Drop the active range (called when a range verb actually runs). */
    clearRange?: () => void;
    /** Put the cursor on stash@{0} — where a rename lands its entry. */
    selectTop?: () => void;
  },
) {
  const handlers: BindingHandlers = {
    "stash.apply": () => {
      const stash = deps.selectedStash();
      if (stash) {
        void ctx.runAction(`applying ${stash.ref}`, `applied ${stash.ref}`, () =>
          stashApply(ctx.repo.root, stash.ref),
        );
      }
    },
    "stash.pop": () => {
      const stash = deps.selectedStash();
      if (stash) {
        void ctx.runAction(`popping ${stash.ref}`, `popped ${stash.ref}`, () =>
          stashPop(ctx.repo.root, stash.ref),
        );
      }
    },
    "stash.rename": () => {
      const stash = deps.selectedStash();
      if (!stash) {
        return;
      }
      ctx.openModal({
        kind: "input",
        title: `Rename ${stash.ref}`,
        // The raw summary, "On <branch>: " and all: the rename writes the
        // message verbatim, so what the modal shows IS what the list will say.
        initial: stash.summary,
        placeholder: "stash message",
        onSubmit: (message) => {
          ctx.closeModal();
          if (message.trim() === stash.summary) {
            return;
          }
          void ctx.runAction("renaming stash", "renamed — now stash@{0}", async () => {
            await renameStash(ctx.repo.root, stash, message);
            deps.selectTop?.();
          });
        },
      });
    },
    "stash.drop": () => {
      const range = deps.selectedRangeStashes?.() ?? null;
      if (range && range.length > 1) {
        ctx.confirm(
          "Drop stashes?",
          `Permanently delete ${range.length} stashes (${range[0]!.ref}‥${range[range.length - 1]!.ref}).`,
          () => {
            deps.clearRange?.();
            return ctx.runAction(
              `dropping ${range.length} stashes`,
              `dropped ${range.length} stashes`,
              // ref AND summary: the mutation verifies each positional ref
              // still means the stash the panel showed before dropping any.
              () => stashDropMany(ctx.repo.root, range),
            );
          },
        );
        return;
      }
      if (range) {
        deps.clearRange?.(); // a one-row range collapses to the single path
      }
      const stash = deps.selectedStash();
      if (stash) {
        ctx.confirm("Drop stash?", `Permanently delete ${stash.ref}: ${stash.summary}`, () =>
          ctx.runAction(`dropping ${stash.ref}`, `dropped ${stash.ref}`, () =>
            stashDrop(ctx.repo.root, stash.ref),
          ),
        );
      }
    },
  };

  return { handlers };
}
