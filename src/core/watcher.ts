import fs from "node:fs";
import path from "node:path";

const DEBOUNCE_MS = 300;
// A continuous event stream (builds, installers) keeps postponing the trailing
// debounce; the max-wait guarantees a refresh at least this often regardless.
const DEBOUNCE_MAX_WAIT_MS = 2000;

// .git churns constantly (FETCH_HEAD, object writes, lock files); only these paths
// represent state the panels actually display.
const GIT_SIGNAL_FILES = new Set([
  "HEAD",
  "index",
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "BISECT_LOG",
]);
// worktrees/ is where `git worktree add/remove` registers linked worktrees —
// without it the branches panel's worktree markers (and guards) go stale until
// an unrelated refresh (review-caught).
const GIT_SIGNAL_PREFIXES = ["refs/", "rebase-merge/", "rebase-apply/", "logs/refs/", "worktrees/"];

// Directories whose churn should never drive a refresh: they are almost always
// gitignored, and background builds / installers write into them continuously —
// without this, a dev server turns the 300ms debounce into a permanent refresh
// loop. Trade-off: a repo that TRACKS one of these won't auto-refresh on edits
// inside it (r still works). A gitignore-aware matcher is the eventual fix (TODO).
// Two tiers: tool caches are noise at ANY depth (monorepo node_modules), but
// the commonly-TRACKED names (dist, build, out, target) are skipped only at
// the top level — `packages/x/build/main.ts` may well be source.
const NOISY_ANYWHERE = new Set([
  "node_modules",
  "coverage",
  ".next",
  ".turbo",
  ".cache",
  ".venv",
  "__pycache__",
]);
const NOISY_TOP_LEVEL = new Set(["dist", "build", "out", "target"]);

function isNoisyPath(relativePath: string) {
  const segments = relativePath.split("/");
  if (segments[0] !== undefined && NOISY_TOP_LEVEL.has(segments[0])) {
    return true;
  }
  return segments.some((segment) => NOISY_ANYWHERE.has(segment));
}

function isSignalGitPath(relativeGitPath: string) {
  if (GIT_SIGNAL_FILES.has(relativeGitPath)) {
    return true;
  }
  return GIT_SIGNAL_PREFIXES.some((prefix) => relativeGitPath.startsWith(prefix));
}

/** Whether `child` lives inside `parent` (both absolute). */
function isInside(parent: string, child: string) {
  const relative = path.relative(parent, child);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/**
 * Watch the working tree and the interesting bits of .git, and invoke onChange
 * (debounced) whenever the panels should refresh. In linked worktrees the git
 * dir (HEAD/index) and common dir (refs) live OUTSIDE the working tree, so they
 * get their own watchers — fs.watch(root) would never see them. Returns a
 * dispose function.
 */
export function watchRepo(
  root: string,
  gitDir: string,
  commonDir: string,
  onChange: () => void,
  /** Called once when a watcher cannot be created (auto-refresh degraded). */
  onDegraded?: (message: string) => void,
) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let firstScheduledAt: number | null = null;
  let disposed = false;

  const fire = () => {
    timer = null;
    firstScheduledAt = null;
    // Re-check: the timer may have fired and queued this callback right
    // before dispose() ran; a stale onChange must not reach the consumer.
    if (!disposed) {
      onChange();
    }
  };

  const schedule = () => {
    if (disposed) {
      return;
    }
    const now = Date.now();
    firstScheduledAt ??= now;
    if (timer) {
      // Max-wait: a continuous event burst must not postpone forever.
      if (now - firstScheduledAt >= DEBOUNCE_MAX_WAIT_MS) {
        return; // the pending timer is about to hit the cap; let it run
      }
      clearTimeout(timer);
    }
    const remainingCap = firstScheduledAt + DEBOUNCE_MAX_WAIT_MS - now;
    timer = setTimeout(fire, Math.min(DEBOUNCE_MS, Math.max(0, remainingCap)));
  };

  const watchers: fs.FSWatcher[] = [];
  // fs.watch can fail outright (inotify watch limit / ENOSPC on large Linux
  // trees). The app must degrade to manual refresh (`r`), not crash at boot.
  const tryWatch = (target: string, listener: fs.WatchListener<string>) => {
    try {
      watchers.push(fs.watch(target, { recursive: true }, listener));
    } catch (error) {
      onDegraded?.(
        `auto-refresh disabled (${error instanceof Error ? error.message.split("\n")[0] : "watch failed"}) — r refreshes`,
      );
    }
  };

  const gitPrefix = isInside(root, gitDir) ? path.relative(root, gitDir) : null;
  tryWatch(root, (_event, filename) => {
    if (!filename) {
      schedule();
      return;
    }
    const normalized = filename.toString();
    if (gitPrefix && normalized.startsWith(`${gitPrefix}/`)) {
      const inGit = normalized.slice(gitPrefix.length + 1);
      if (isSignalGitPath(inGit)) {
        schedule();
      }
      return;
    }
    if (isNoisyPath(normalized)) {
      return;
    }
    schedule();
  });

  // External git dirs (linked worktrees): watch them directly, filtered to
  // signal paths so object/pack churn doesn't cause refresh storms.
  const externalGitDirs = [gitDir, commonDir].filter(
    (dir, index, dirs) => !isInside(root, dir) && dir !== root && dirs.indexOf(dir) === index,
  );
  for (const dir of externalGitDirs) {
    tryWatch(dir, (_event, filename) => {
      if (!filename || isSignalGitPath(filename.toString())) {
        schedule();
      }
    });
  }

  return () => {
    disposed = true;
    if (timer) {
      clearTimeout(timer);
    }
    for (const watcher of watchers) {
      watcher.close();
    }
  };
}
