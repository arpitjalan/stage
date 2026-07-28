import { basename } from "node:path";
import { useCallback, useEffect, useRef, useState, type ComponentProps } from "react";
import { detectRepo } from "../core/repo";
import { recordRecentRepo } from "../core/state";
import { App } from "./App";
import { REPO_GONE_ERROR } from "./lib/repoSwitch";

type AppProps = ComponentProps<typeof App>;

/**
 * The one component above <App>: it owns WHICH repo the session points at, so
 * switching worktrees — or descending into a submodule — is a React remount,
 * not a hand-written state reset. `key={repo.root}` makes React unmount the old
 * App wholesale — watcher, auto-fetch timer, selections, lenses, modals all
 * reset by construction, the exact fresh-boot semantics minus process startup
 * (lazygit instead swaps its gui.State in place and keeps per-repo state; ours
 * deliberately resets — recorded divergence). It also keeps a PARENT-PATH STACK:
 * entering a submodule pushes the current root so a top-level esc can pop back
 * to the superproject (lazygit's submodule navigation). A worktree switch is a
 * flat re-root and CLEARS the stack — you have left the submodule's tree.
 * Deliberately module-global across the switch: the mutation queue (drained by
 * the caller first), the command-log ring (a SESSION log — its entries stay
 * true), and the oid-keyed log caches (keyed by root, inert).
 */
export function Session(props: AppProps) {
  const [current, setCurrent] = useState<{ repo: AppProps["repo"]; notice: string | null }>({
    repo: props.repo,
    notice: props.initialNotice ?? null,
  });
  // The superproject chain entered into, top last. Each entry's label is the
  // PARENT's own name (dir basename) — it feeds the "returned to …" notice.
  // Refs, not state derivations: the stable callbacks below must read the live
  // stack and the live current root without re-creating per push (the repo's
  // ref-mirror idiom), and React updaters must stay pure.
  const stackRef = useRef<Array<{ root: string; label: string }>>([]);
  const [stackDepth, setStackDepth] = useState(0);
  const currentRootRef = useRef(current.repo.root);
  currentRootRef.current = current.repo.root;

  // Every root this session points at, recorded most-recent-first. Session's
  // initial state IS the boot repo, so this one site covers boot, worktree
  // switches, submodule descents and pops. Fire-and-forget: recording is best
  // effort and must never reach the render path.
  const root = current.repo.root;
  useEffect(() => {
    void recordRecentRepo(root);
  }, [root]);

  /** Re-point the session; returns an error message instead of switching when
   *  the target is not usable (the caller shows it — no remount happens).
   *  `notice` overrides the worktree wording for a plain repo hop. */
  const switchRepo = useCallback(
    async (path: string, label: string, notice?: string): Promise<string | null> => {
      const next = await detectRepo(path);
      if (!next) {
        // lazygit's ErrWorktreeMovedOrRemoved case: the dir vanished or its
        // gitfile no longer resolves.
        return REPO_GONE_ERROR;
      }
      try {
        // Keep the process cwd honest: $EDITOR spawns and custom commands
        // inherit it (lazygit chdirs too).
        process.chdir(next.root);
      } catch {
        return "cannot enter the worktree directory";
      }
      // A worktree is a flat re-root, not a submodule descent: leaving the tree
      // drops the way back to any superproject.
      stackRef.current = [];
      setStackDepth(0);
      setCurrent({ repo: next, notice: notice ?? `switched to worktree ${label}` });
      return null;
    },
    [],
  );

  /** Descend into a submodule: push the CURRENT root, then re-point. Returns an
   *  error string (caller notices) and pushes nothing when the target is bad. */
  const enterRepo = useCallback(async (target: string, label: string): Promise<string | null> => {
    const next = await detectRepo(target);
    if (!next) {
      return "not a repository";
    }
    try {
      process.chdir(next.root);
    } catch {
      return "cannot enter the submodule directory";
    }
    const parentRoot = currentRootRef.current;
    stackRef.current = [...stackRef.current, { root: parentRoot, label: basename(parentRoot) }];
    setStackDepth(stackRef.current.length);
    setCurrent({ repo: next, notice: `entered submodule ${label}` });
    return null;
  }, []);

  /** Pop back to the superproject. Returns an error string when the parent
   *  moved (the stack entry is dropped anyway — there is nothing to return to). */
  const popRepo = useCallback(async (): Promise<string | null> => {
    const parent = stackRef.current[stackRef.current.length - 1];
    if (!parent) {
      return null;
    }
    stackRef.current = stackRef.current.slice(0, -1);
    setStackDepth(stackRef.current.length);
    const next = await detectRepo(parent.root);
    if (!next) {
      return "superproject is no longer a repository";
    }
    try {
      process.chdir(next.root);
    } catch {
      return "cannot return to the superproject directory";
    }
    setCurrent({ repo: next, notice: `returned to ${parent.label}` });
    return null;
  }, []);

  return (
    // `key` before the spread: after it, Bun drops this element to the classic
    // JSX runtime. AppProps cannot carry a key, so nothing can shadow it.
    <App
      key={current.repo.root}
      {...props}
      repo={current.repo}
      initialNotice={current.notice}
      onSwitchRepo={switchRepo}
      onEnterRepo={enterRepo}
      onPopRepo={popRepo}
      repoStackDepth={stackDepth}
    />
  );
}
