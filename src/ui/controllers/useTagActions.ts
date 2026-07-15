import { checkoutTag, createTag, deleteTag, isPushRejection, pushTag } from "../../core/mutations";
import type { RepoActivity, Tag } from "../../core/types";
import type { BindingHandlers, ControllerContext } from "./context";

/** Tags-panel actions (the branches slot's second tab). */
export function useTagActions(
  ctx: ControllerContext,
  deps: {
    selectedTag: () => Tag | undefined;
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

  const pushSelected = (tag: Tag) => {
    // Owns its error branch rather than going through runAction: a rejection is
    // an expected outcome here, not a failure to report.
    void (async () => {
      ctx.showNotice(`pushing ${tag.name}…`);
      try {
        await pushTag(ctx.repo.root, tag.name);
        ctx.showNotice(`pushed ${tag.name}`);
      } catch (error) {
        if (isPushRejection(error)) {
          // Only a MOVED tag rejects — re-pushing an identical one succeeds. No
          // force path: overwriting a published tag rewrites a label for
          // everyone, and --force-with-lease has no analogue that makes it safe.
          ctx.showNotice(`✗ origin already has a different ${tag.name} — delete it there first`);
        } else {
          ctx.reportError(error);
        }
      }
      ctx.bumpRefresh();
    })();
  };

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
    "tags.delete": () => {
      const tag = deps.selectedTag();
      if (tag) {
        ctx.confirm("Delete tag?", `Delete ${tag.name} locally.`, () =>
          ctx.runAction(`deleting ${tag.name}`, `deleted ${tag.name}`, () =>
            deleteTag(ctx.repo.root, tag.name),
          ),
        );
      }
    },
    "tags.push": () => {
      const tag = deps.selectedTag();
      if (tag) {
        pushSelected(tag);
      }
    },
  };

  // tags.reset is wired in the shell: the reset menu belongs to the history
  // domain, and a tag resets through the same soft/mixed/hard flow as a commit.
  return { handlers, openCreateModal, withCommit };
}
