import os from "node:os";
import path from "node:path";
import { forgetRecentRepo, readState } from "../../core/state";
import { REPO_GONE_ERROR, makeRepoSwitch } from "../lib/repoSwitch";
import type { BindingHandlers, ControllerContext } from "./context";

/**
 * lazygit's openRecentRepos (<c-r>): the repositories this machine has had
 * open, most-recent-first, re-pointing the whole session at the one you pick
 * (the worktree-switch remount — see Session.tsx). The list itself lives in
 * core/state.ts; this controller only reads it, filters it, and switches.
 */
export function useRecentRepos(
  ctx: ControllerContext,
  deps: {
    /** True while a custom patch is being built — its state is in-memory and
     *  the switch remount would silently drop it. */
    patchActive?: () => boolean;
    /** Session's remount switch; absent = switching unavailable (never in
     *  practice — main.tsx and the harness both render Session). */
    switchRepo?: (path: string, label: string, notice?: string) => Promise<string | null>;
  },
) {
  const beginSwitch = makeRepoSwitch({ showNotice: ctx.showNotice, patchActive: deps.patchActive });

  /** ~-collapsed, which is what the picker shows and submits: the full path is
   *  what disambiguates the duplicate basenames (`web`, `api`) a
   *  basename-first label would collapse together. */
  const label = (root: string) => {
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

  const open = async () => {
    const state = await readState();
    // Switching to where you already are is a remount that discards every
    // selection for nothing.
    const roots = (state.recentRepos ?? []).filter((root) => root !== ctx.repo.root);
    if (roots.length === 0) {
      ctx.showNotice("no other recent repositories");
      return;
    }
    const byLabel = new Map(roots.map((root) => [label(root), root]));
    ctx.openModal({
      kind: "typeahead",
      title: "Recent repositories",
      placeholder: "repository path",
      suggestions: [...byLabel.keys()],
      // A picker, not a prompt: the list IS the choice, so ↑↓ + Enter switches
      // without typing (a typed path stage has never opened is not a hit here,
      // unlike checkout-by-name, where git DWIMs the literal).
      picker: true,
      onSubmit: (value) => {
        ctx.closeModal();
        // The corpus entry VERBATIM — never trimmed: a root whose path carries
        // leading/trailing whitespace is a legal directory, and trimming would
        // make its own label miss the map key that produced it.
        const root = byLabel.get(value);
        if (root === undefined) {
          ctx.showNotice("no matching repository");
          return;
        }
        switchTo(root);
      },
    });
  };

  const handlers: BindingHandlers = {
    "global.recentRepos": () => void open(),
  };

  return { handlers };
}
