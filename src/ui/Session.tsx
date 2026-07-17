import { useCallback, useState, type ComponentProps } from "react";
import { detectRepo } from "../core/repo";
import { App } from "./App";

type AppProps = ComponentProps<typeof App>;

/**
 * The one component above <App>: it owns WHICH repo the session points at, so
 * switching worktrees is a React remount, not a hand-written state reset.
 * `key={repo.root}` makes React unmount the old App wholesale — watcher,
 * auto-fetch timer, selections, lenses, modals all reset by construction, the
 * exact fresh-boot semantics minus process startup (lazygit instead swaps its
 * gui.State in place and keeps per-repo state; ours deliberately resets —
 * recorded divergence). Also no repo-path stack: lazygit can pop back to a
 * parent repo (submodule navigation); each switch here is a flat re-root.
 * Deliberately module-global across the switch: the
 * mutation queue (drained by the caller first), the command-log ring (a
 * SESSION log — its entries stay true), and the oid-keyed log caches (keyed
 * by root, inert).
 */
export function Session(props: AppProps) {
  const [current, setCurrent] = useState<{ repo: AppProps["repo"]; notice: string | null }>({
    repo: props.repo,
    notice: props.initialNotice ?? null,
  });

  /** Re-point the session; returns an error message instead of switching when
   *  the target is not usable (the caller shows it — no remount happens). */
  const switchRepo = useCallback(async (path: string, label: string): Promise<string | null> => {
    const next = await detectRepo(path);
    if (!next) {
      // lazygit's ErrWorktreeMovedOrRemoved case: the dir vanished or its
      // gitfile no longer resolves.
      return "not a repository — worktree moved or removed?";
    }
    try {
      // Keep the process cwd honest: $EDITOR spawns and custom commands
      // inherit it (lazygit chdirs too).
      process.chdir(next.root);
    } catch {
      return "cannot enter the worktree directory";
    }
    setCurrent({ repo: next, notice: `switched to worktree ${label}` });
    return null;
  }, []);

  return (
    <App
      {...props}
      key={current.repo.root}
      repo={current.repo}
      initialNotice={current.notice}
      onSwitchRepo={switchRepo}
    />
  );
}
