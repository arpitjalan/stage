import {
  checkoutTag,
  createTag,
  deleteRemoteTag,
  deleteTag,
  isPushRejection,
  pushTag,
} from "../../core/mutations";
import type { Remote, RepoActivity, Tag } from "../../core/types";
import type { BindingHandlers, ControllerContext } from "./context";

/** Tags-panel actions (the branches slot's third tab). */
export function useTagActions(
  ctx: ControllerContext,
  deps: {
    selectedTag: () => Tag | undefined;
    remotes: () => Remote[];
    activity: () => RepoActivity;
  },
) {
  // Same gate as the branches panel: checking out or resetting while another
  // operation is paused fails, and conflictInterceptor would MASK the error as
  // "the conflict", lying about what happened.
  const guardOperation = (action: () => void) => {
    if (deps.activity() !== "normal") {
      ctx.showNotice("finish the current operation first (C continue · x abort)");
      return;
    }
    action();
  };

  /** Tags pointing at a tree or blob have no commit to act on. */
  const withCommit = (tag: Tag, action: (commit: NonNullable<Tag["commit"]>) => void) => {
    if (!tag.commit) {
      ctx.showNotice(`${tag.name} does not point at a commit`);
      return;
    }
    action(tag.commit);
  };

  /** The create flow, shared by the tags panel (n) and the commits panel (T). */
  const openCreateModal = (title: string, ref: string) => {
    ctx.openModal({
      kind: "tag",
      title,
      onSubmit: (name, message) => {
        ctx.closeModal();
        void ctx.runAction(`tagging ${name}`, `created ${name}`, () =>
          // An empty message means lightweight — git's own distinction, so the
          // modal never asks which kind the user wants.
          createTag(ctx.repo.root, name, ref, message || undefined),
        );
      },
    });
  };

  /**
   * The remote picker every tag↔remote action shares: no remotes refuses, a
   * single remote goes straight through (lazygit always prompts — for the
   * common one-remote repo that prompt is pure friction), several open a menu.
   */
  const pickRemote = (title: string, then: (remote: string) => void) => {
    const remotes = deps.remotes();
    if (remotes.length === 0) {
      ctx.showNotice("no remotes configured");
      return;
    }
    if (remotes.length === 1) {
      then(remotes[0]!.name);
      return;
    }
    ctx.openModal({
      kind: "menu",
      title,
      selectedIndex: 0,
      items: remotes.map((remote) => ({ label: remote.name, description: remote.urls[0] })),
      onPick: (index) => {
        ctx.closeModal();
        then(remotes[index]!.name);
      },
    });
  };

  const pushSelected = (tag: Tag, remote: string) => {
    // Owns its error branch rather than going through runAction: a rejection is
    // an expected outcome here, not a failure to report.
    void (async () => {
      ctx.showNotice(`pushing ${tag.name} to ${remote}…`);
      try {
        await pushTag(ctx.repo.root, remote, tag.name);
        ctx.showNotice(`pushed ${tag.name} to ${remote}`);
      } catch (error) {
        if (isPushRejection(error)) {
          // Only a MOVED tag rejects — re-pushing an identical one succeeds. No
          // force path: overwriting a published tag rewrites a label for
          // everyone, and --force-with-lease has no analogue that makes it safe.
          ctx.showNotice(`✗ ${remote} already has a different ${tag.name} — delete it there first`);
        } else {
          ctx.reportError(error);
        }
      }
      ctx.bumpRefresh();
    })();
  };

  // `viaMenu` sets requireYes: the delete menu is picked with Enter and its
  // onPick opens this confirm synchronously, so a repeat/double Enter would
  // otherwise carry into the accept — the customCommands run-preview class
  // (see ActiveModal.requireYes). The direct no-remotes path keeps the plain
  // confirm, like every other bare-keypress delete.
  const confirmLocalDelete = (tag: Tag, viaMenu = false) =>
    ctx.openModal({
      kind: "confirm",
      title: "Delete tag?",
      message: `Delete ${tag.name} locally.`,
      requireYes: viaMenu || undefined,
      action: () =>
        ctx.runAction(`deleting ${tag.name}`, `deleted ${tag.name}`, () =>
          deleteTag(ctx.repo.root, tag.name),
        ),
    });

  /** Delete on the remote (and locally too for "both") — remote FIRST,
   *  lazygit's order: a failed push leaves the local tag intact to retry.
   *  Always menu-reached, so always requireYes (see confirmLocalDelete). */
  const confirmRemoteDelete = (tag: Tag, remote: string, alsoLocal: boolean) =>
    ctx.openModal({
      kind: "confirm",
      title: "Delete tag?",
      message: alsoLocal
        ? `Delete ${tag.name} locally AND on ${remote}.`
        : `Delete ${tag.name} on ${remote} (the local tag stays).`,
      requireYes: true,
      action: () =>
        ctx.runAction(
          `deleting ${tag.name} on ${remote}`,
          alsoLocal
            ? `deleted ${tag.name} (local + ${remote})`
            : `deleted ${tag.name} on ${remote}`,
          async () => {
            await deleteRemoteTag(ctx.repo.root, remote, tag.name);
            if (alsoLocal) {
              await deleteTag(ctx.repo.root, tag.name);
            }
          },
        ),
    });

  const handlers: BindingHandlers = {
    "tags.checkout": () => {
      const tag = deps.selectedTag();
      if (tag) {
        guardOperation(() =>
          withCommit(tag, () =>
            ctx.runAction(`checking out ${tag.name}`, `checked out ${tag.name} (detached)`, () =>
              checkoutTag(ctx.repo.root, tag.name),
            ),
          ),
        );
      }
    },
    "tags.new": () => openCreateModal("New tag on HEAD", "HEAD"),
    // lazygit's delete menu (local / remote / both) — but only when a remote
    // exists to make the question real; a remote-less repo keeps the direct
    // local confirm.
    "tags.delete": () => {
      const tag = deps.selectedTag();
      if (!tag) {
        return;
      }
      if (deps.remotes().length === 0) {
        confirmLocalDelete(tag);
        return;
      }
      ctx.openModal({
        kind: "menu",
        title: `Delete ${tag.name}`,
        selectedIndex: 0,
        items: [
          { label: "delete locally" },
          { label: "delete from remote", description: "the local tag stays" },
          { label: "delete locally and from remote", danger: true },
        ],
        onPick: (index) => {
          ctx.closeModal();
          if (index === 0) {
            confirmLocalDelete(tag, true);
          } else {
            pickRemote(`Delete ${tag.name} from which remote?`, (remote) =>
              confirmRemoteDelete(tag, remote, index === 2),
            );
          }
        },
      });
    },
    "tags.push": () => {
      const tag = deps.selectedTag();
      if (tag) {
        pickRemote(`Push ${tag.name} to which remote?`, (remote) => pushSelected(tag, remote));
      }
    },
  };

  // tags.reset is wired in the shell: the reset menu belongs to the history
  // domain, and a tag resets through the same soft/mixed/hard flow as a commit.
  return { handlers, openCreateModal, withCommit };
}
