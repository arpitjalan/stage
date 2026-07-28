import os from "node:os";
import path from "node:path";
import { readRepoHeadLabel } from "../../core/repoBranch";
import { forgetRecentRepo, readState } from "../../core/state";
import { REPO_GONE_ERROR, makeRepoSwitch } from "../lib/repoSwitch";
import type { BindingHandlers, ControllerContext } from "./context";

/**
 * lazygit's openRecentRepos (<c-r>): the repositories this machine has had
 * open, most-recent-first, re-pointing the whole session at the one you pick
 * (the worktree-switch remount — see Session.tsx). The list itself lives in
 * core/state.ts; this controller only reads it, filters it, and switches.
 */
/** How long the picker waits on the branch labels before opening without them. */
const LABEL_BUDGET_MS = 200;

export function useRecentRepos(
  ctx: ControllerContext,
  deps: {
    /** True while a custom patch is being built — its state is in-memory and
     *  the switch remount would silently drop it. */
    patchActive?: () => boolean;
    /** Session's remount switch; absent = switching unavailable (never in
     *  practice — main.tsx and the harness both render Session). */
    switchRepo?: (path: string, label: string, notice?: string) => Promise<string | null>;
    /** list.open's focus-diff, for the Enter that shadows it on the Status
     *  panel: with nothing to switch to, the shadow must give the key back. */
    focusDiff?: () => void;
  },
) {
  const beginSwitch = makeRepoSwitch({ showNotice: ctx.showNotice, patchActive: deps.patchActive });

  /** ~-collapsed, the picker's path column: the full path is what
   *  disambiguates the duplicate basenames (`web`, `api`) the name column
   *  collapses together, which is why that column truncates from the LEFT. */
  const collapseHome = (root: string) => {
    const home = os.homedir();
    return root === home || root.startsWith(`${home}${path.sep}`)
      ? `~${root.slice(home.length)}`
      : root;
  };

  const switchTo = (root: string) => {
    const name = path.basename(root);
    beginSwitch(
      () => deps.switchRepo?.(root, name, `switched to ${name}`) ?? Promise.resolve(null),
      (message) => {
        // A dead entry teaches you it is dead exactly once.
        if (message === REPO_GONE_ERROR) {
          void forgetRecentRepo(root);
        }
      },
    );
  };

  const open = async (onEmpty?: () => void) => {
    const state = await readState();
    // Switching to where you already are is a remount that discards every
    // selection for nothing.
    const roots = (state.recentRepos ?? []).filter((root) => root !== ctx.repo.root);
    if (roots.length === 0) {
      if (onEmpty) {
        onEmpty();
        return;
      }
      ctx.showNotice("no other recent repositories");
      return;
    }
    // A recorded root can sit on a mount that has gone away; the label reads
    // are async so nothing blocks the loop, and one hung root must not hold the
    // picker shut — past the budget it renders unlabelled, like an unreadable
    // one, while the healthy roots keep their branch.
    const overBudget = new Promise<string>((resolve) => {
      setTimeout(() => resolve(""), LABEL_BUDGET_MS);
    });
    const labels = await Promise.all(
      roots.map((root) => Promise.race([readRepoHeadLabel(root), overBudget])),
    );
    ctx.openModal({
      kind: "typeahead",
      title: "Recent repositories",
      placeholder: "repository name or path",
      // lazygit's three columns (repos_helper.go): name, branch, path. The
      // branch is read off .git rather than spawned — see readRepoHeadLabel.
      suggestions: roots.map((root, index) => ({
        value: root,
        columns: [path.basename(root), labels[index] ?? "", collapseHome(root)],
        // Name and path only. A branch in the filter text would make `main`
        // match nearly every row — noise, not a narrowing.
        filterText: `${path.basename(root)} ${collapseHome(root)}`,
      })),
      // A picker, not a prompt: the list IS the choice, so ↑↓ + Enter switches
      // without typing (a typed path stage has never opened is not a hit here,
      // unlike checkout-by-name, where git DWIMs the literal).
      picker: true,
      onSubmit: (root) => {
        ctx.closeModal();
        switchTo(root);
      },
    });
  };

  // Both entry points are the same act: lazygit binds its recent-repos menu to
  // <c-r> globally AND to Enter on the Status panel (status_controller.go).
  const handlers: BindingHandlers = {
    "global.recentRepos": () => void open(),
    // On a first run there is nothing to switch to, and Enter on Status is the
    // historical focus-diff gesture: give it back rather than spending the key
    // on a notice (which would also blank the footer hint that teaches l/→).
    "status.recentRepos": () => void open(deps.focusDiff),
  };

  return { handlers };
}
