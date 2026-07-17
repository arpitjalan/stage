import {
  addRemote,
  checkoutBranch,
  checkoutRemoteDetached,
  checkoutTrackingBranch,
  createBranch,
  deleteRemoteBranch,
  fetchRemote,
  removeRemote,
  renameRemote,
  setRemoteUrl,
} from "../../core/mutations";
import type { Branch, RepoActivity, Worktree } from "../../core/types";
import { remoteBranchFullName, type RemoteRow } from "../lib/remoteRows";
import type { BindingHandlers, ControllerContext } from "./context";

/** Remotes-panel actions (the branches slot's second tab). Handlers branch on
 *  the selected row's kind — remote header vs tracking branch — the files
 *  panel's dir/file precedent. */
export function useRemoteActions(
  ctx: ControllerContext,
  deps: {
    selectedRow: () => RemoteRow | undefined;
    /** Local branches — the checkout shortcut and name-collision guard. */
    branches: () => Branch[];
    activity: () => RepoActivity;
    /** The OTHER worktree holding a local branch, if any — the checkout
     *  shortcut below lands on a LOCAL branch and needs the same guard as
     *  the branches panel. */
    otherWorktree?: (branchName: string) => Worktree | undefined;
    toggleExpand: (remoteName: string) => void;
  },
) {
  // Same gate as the branches/tags panels: a checkout while an operation is
  // paused fails, and conflictInterceptor would MASK the error as "the
  // conflict", lying about what happened.
  const guardOperation = (action: () => void) => {
    if (deps.activity() !== "normal") {
      ctx.showNotice("finish the current operation first (C continue · x abort)");
      return;
    }
    action();
  };

  const checkoutBranchRow = (branch: { remote: string; name: string }) => {
    const full = `${branch.remote}/${branch.name}`;
    // A local branch already named like the remote one: check it out directly
    // (lazygit's shortcut — it almost certainly tracks this branch). Skipped
    // for a leading-dash name: bare `git checkout <name>` would read it as a
    // flag, while the menu paths below are dash-safe (`-b` consumes the next
    // token; the detach path is fully qualified).
    if (
      !branch.name.startsWith("-") &&
      deps.branches().some((local) => !local.detached && local.name === branch.name)
    ) {
      // The shortcut lands on the LOCAL branch, so the worktree guard applies
      // exactly as in the branches panel (review-caught bypass).
      const worktree = deps.otherWorktree?.(branch.name);
      if (worktree) {
        ctx.showNotice(`checked out in worktree ${worktree.name}`);
        return;
      }
      void ctx.runAction(`checking out ${branch.name}`, `checked out ${branch.name}`, () =>
        checkoutBranch(ctx.repo.root, branch.name),
      );
      return;
    }
    ctx.openModal({
      kind: "menu",
      title: `Checkout ${full}`,
      selectedIndex: 0,
      items: [
        { label: `new local branch ${branch.name}`, description: `tracks ${full}` },
        { label: "detached HEAD", description: "just look around" },
      ],
      onPick: (index) => {
        ctx.closeModal();
        if (index === 0) {
          void ctx.runAction(
            `checking out ${branch.name}`,
            `switched to new branch ${branch.name} (tracks ${full})`,
            () => checkoutTrackingBranch(ctx.repo.root, branch.name, branch.remote, branch.name),
          );
        } else {
          void ctx.runAction(`checking out ${full}`, `checked out ${full} (detached)`, () =>
            checkoutRemoteDetached(ctx.repo.root, branch.remote, branch.name),
          );
        }
      },
    });
  };

  /** Add a remote: name then URL, then fetch it so its branches appear —
   *  lazygit's add flow. One action: a bad URL surfaces as the fetch error
   *  with the remote kept (fixable via e), exactly like lazygit. */
  const openAddRemoteModal = () => {
    ctx.openModal({
      kind: "input",
      title: "New remote name",
      placeholder: "origin",
      initial: "",
      onSubmit: (name) => {
        ctx.openModal({
          kind: "input",
          title: `URL for ${name}`,
          placeholder: "git@host:owner/repo.git",
          initial: "",
          onSubmit: (url) => {
            ctx.closeModal();
            void ctx.runAction(`adding remote ${name}`, `added remote ${name}`, async () => {
              await addRemote(ctx.repo.root, name, url);
              try {
                await fetchRemote(ctx.repo.root, name);
              } catch (error) {
                // The remote DID land (fixable via e) — a bare fetch error
                // would hide that and read as if the add itself failed.
                const first = error instanceof Error ? error.message.split("\n")[0] : String(error);
                throw new Error(`added ${name}, but fetching it failed: ${first}`);
              }
            });
          },
        });
      },
    });
  };

  const openNewBranchModal = (branch: { remote: string; name: string }) => {
    const full = `${branch.remote}/${branch.name}`;
    ctx.openModal({
      kind: "input",
      title: `New branch off ${full}`,
      placeholder: "branch name",
      // Prefilled with the short name, lazygit's suggestion.
      initial: branch.name,
      onSubmit: (name) => {
        ctx.closeModal();
        void ctx.runAction(`creating ${name}`, `switched to new branch ${name}`, () =>
          createBranch(ctx.repo.root, name, `refs/remotes/${full}`),
        );
      },
    });
  };

  /** Edit a remote: rename (skipped when unchanged), then its URL — lazygit's
   *  two-step prompt chain. */
  const openEditRemoteModal = (remote: { name: string; urls: string[] }) => {
    ctx.openModal({
      kind: "input",
      title: `Rename remote ${remote.name}`,
      placeholder: "remote name",
      initial: remote.name,
      onSubmit: (newName) => {
        ctx.openModal({
          kind: "input",
          title: `URL for ${newName}`,
          placeholder: "git@host:owner/repo.git",
          initial: remote.urls[0] ?? "",
          onSubmit: (url) => {
            ctx.closeModal();
            const renaming = newName !== remote.name;
            const changingUrl = url !== (remote.urls[0] ?? "");
            if (!renaming && !changingUrl) {
              return;
            }
            void ctx.runAction(`updating ${newName}`, `updated remote ${newName}`, async () => {
              if (renaming) {
                await renameRemote(ctx.repo.root, remote.name, newName);
              }
              if (changingUrl) {
                await setRemoteUrl(ctx.repo.root, newName, url);
              }
            });
          },
        });
      },
    });
  };

  const handlers: BindingHandlers = {
    "remotes.checkout": () => {
      const row = deps.selectedRow();
      if (!row) {
        return;
      }
      if (row.kind === "remote") {
        deps.toggleExpand(row.remote.name);
        return;
      }
      guardOperation(() => checkoutBranchRow(row.branch));
    },
    "remotes.new": () => {
      const row = deps.selectedRow();
      if (row?.kind === "branch") {
        guardOperation(() => openNewBranchModal(row.branch));
        return;
      }
      openAddRemoteModal();
    },
    "remotes.delete": () => {
      const row = deps.selectedRow();
      if (!row) {
        return;
      }
      if (row.kind === "remote") {
        ctx.confirm(
          "Remove remote?",
          `Remove ${row.remote.name} and its tracking branches (the remote repository is untouched).`,
          () =>
            ctx.runAction(`removing ${row.remote.name}`, `removed remote ${row.remote.name}`, () =>
              removeRemote(ctx.repo.root, row.remote.name),
            ),
        );
        return;
      }
      const full = remoteBranchFullName(row.branch);
      ctx.confirm(
        "Delete remote branch?",
        `Delete ${row.branch.name} ON ${row.branch.remote}.`,
        () =>
          ctx.runAction(`deleting ${full}`, `deleted ${full}`, () =>
            deleteRemoteBranch(ctx.repo.root, row.branch.remote, row.branch.name),
          ),
      );
    },
    "remotes.edit": () => {
      const row = deps.selectedRow();
      if (!row) {
        return;
      }
      if (row.kind !== "remote") {
        ctx.showNotice("select a remote row to edit (name/URL)");
        return;
      }
      openEditRemoteModal(row.remote);
    },
    "remotes.fetch": () => {
      const row = deps.selectedRow();
      if (!row) {
        return;
      }
      // Either row kind names its remote; fetch that one.
      const name = row.kind === "remote" ? row.remote.name : row.branch.remote;
      void ctx.runAction(`fetching ${name}`, `fetched ${name}`, () =>
        fetchRemote(ctx.repo.root, name),
      );
    },
  };

  // remotes.open is wired in the shell: enter toggles a remote row (the
  // files-panel dir gesture) but focuses the main pane on a branch row, and
  // focus belongs to the shell.
  return { handlers };
}
