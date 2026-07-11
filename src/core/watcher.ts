import fs from "node:fs";
import path from "node:path";

const DEBOUNCE_MS = 300;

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
const GIT_SIGNAL_PREFIXES = ["refs/", "rebase-merge/", "rebase-apply/", "logs/refs/"];

// Directories whose churn should never drive a refresh: they are almost always
// gitignored, and background builds / installers write into them continuously —
// without this, a dev server turns the 300ms debounce into a permanent refresh
// loop. Trade-off: a repo that TRACKS one of these won't auto-refresh on edits
// inside it (r still works). A gitignore-aware matcher is the eventual fix (TODO).
const NOISY_SEGMENTS = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  "target",
  "coverage",
  ".next",
  ".turbo",
  ".cache",
  ".venv",
  "__pycache__",
]);

function isNoisyPath(relativePath: string) {
  return relativePath.split("/").some((segment) => NOISY_SEGMENTS.has(segment));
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
) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const schedule = () => {
    if (disposed) {
      return;
    }
    if (timer) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      timer = null;
      // Re-check: the timer may have fired and queued this callback right
      // before dispose() ran; a stale onChange must not reach the consumer.
      if (!disposed) {
        onChange();
      }
    }, DEBOUNCE_MS);
  };

  const watchers: fs.FSWatcher[] = [];

  const gitPrefix = isInside(root, gitDir) ? path.relative(root, gitDir) : null;
  watchers.push(
    fs.watch(root, { recursive: true }, (_event, filename) => {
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
    }),
  );

  // External git dirs (linked worktrees): watch them directly, filtered to
  // signal paths so object/pack churn doesn't cause refresh storms.
  const externalGitDirs = [gitDir, commonDir].filter(
    (dir, index, dirs) => !isInside(root, dir) && dir !== root && dirs.indexOf(dir) === index,
  );
  for (const dir of externalGitDirs) {
    watchers.push(
      fs.watch(dir, { recursive: true }, (_event, filename) => {
        if (!filename || isSignalGitPath(filename.toString())) {
          schedule();
        }
      }),
    );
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
