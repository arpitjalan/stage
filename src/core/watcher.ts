import fs from "node:fs";
import path from "node:path";
import { runGit } from "./gitRunner";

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
// an unrelated refresh (review-caught). info/ holds the exclude file — an
// ignore-RULE change must refresh like a .gitignore edit does.
const GIT_SIGNAL_PREFIXES = [
  "refs/",
  "rebase-merge/",
  "rebase-apply/",
  "logs/refs/",
  "worktrees/",
  "info/",
];

// The DEGRADED-mode filter only: when check-ignore itself fails (broken repo
// state), fall back to the old hardcoded noise heuristic rather than storming.
// The live path classifies by git's own ignore semantics instead — the same
// authority the panel listings use (`--exclude-standard`), so a repo that
// TRACKS dist/ refreshes on edits there and an untracked-but-unlisted build
// dir no longer storms.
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

/**
 * Split one debounce burst's worktree paths into git-relevant and ignored,
 * using git's OWN semantics: one `check-ignore --stdin -z` spawn (stdin, so a
 * storm-sized burst has no argv limit). check-ignore is INDEX-AWARE (since
 * git 1.8.2): a tracked file never reports ignored, so the force-added-into-
 * an-ignored-dir case lands on the normal channel with no second spawn —
 * review-probed; an earlier ls-files second stage here was dead code and the
 * only argv-limit (E2BIG) exposure. Ignore-rule files (.gitignore at any
 * depth) are normal unconditionally: a rule edit re-derives everything
 * downstream. Throws only if git itself fails (e.g. a truncated index); the
 * caller degrades to the noisy list.
 */
export async function classifyWorktreePaths(
  root: string,
  paths: readonly string[],
): Promise<{ normal: string[]; ignored: string[] }> {
  const normal: string[] = [];
  const candidates: string[] = [];
  for (const relative of paths) {
    // An empty string would be a fatal "not a valid pathspec" to check-ignore.
    if (relative === "") {
      continue;
    }
    if (relative.split("/").pop() === ".gitignore") {
      normal.push(relative);
    } else {
      candidates.push(relative);
    }
  }
  if (candidates.length === 0) {
    return { normal, ignored: [] };
  }

  // Exit 1 = "none of these are ignored" — a normal outcome, not an error.
  const check = await runGit(["check-ignore", "--stdin", "-z"], {
    cwd: root,
    input: `${candidates.join("\0")}\0`,
    acceptExitCodes: [0, 1],
  });
  const ignoredSet = new Set(check.stdout.split("\0").filter((entry) => entry !== ""));
  const ignored: string[] = [];
  for (const candidate of candidates) {
    (ignoredSet.has(candidate) ? ignored : normal).push(candidate);
  }
  return { normal, ignored };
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
  /** The IGNORED channel: untracked-and-gitignored paths from a burst — the
   *  explorer's lazy layer may care, the git views never do. Absent = the
   *  classified paths are simply dropped. */
  onIgnoredPaths?: (paths: string[]) => void,
) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let firstScheduledAt: number | null = null;
  let disposed = false;
  // One burst's accumulated facts, drained by fire(): worktree paths await
  // classification; a git-dir signal (or a filename-less event) needs no
  // classification and forces the git channel.
  let pendingPaths = new Set<string>();
  let pendingSignal = false;

  const fire = () => {
    timer = null;
    firstScheduledAt = null;
    // Re-check: the timer may have fired and queued this callback right
    // before dispose() ran; a stale dispatch must not reach the consumer.
    if (disposed) {
      return;
    }
    const paths = [...pendingPaths];
    const signal = pendingSignal;
    pendingPaths = new Set();
    pendingSignal = false;
    void (async () => {
      let normal: string[] = [];
      let ignored: string[] = [];
      if (paths.length > 0) {
        try {
          ({ normal, ignored } = await classifyWorktreePaths(root, paths));
        } catch {
          // check-ignore itself failed: degrade to the old heuristic rather
          // than storming (or going silent).
          normal = paths.filter((relative) => !isNoisyPath(relative));
          ignored = [];
        }
      }
      // Events during the classification spawns accumulated into the NEW
      // pending set and have their own scheduled timer — no re-dispatch here.
      if (disposed) {
        return;
      }
      if (signal || normal.length > 0) {
        onChange();
      }
      if (ignored.length > 0) {
        onIgnoredPaths?.(ignored);
      }
    })();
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
      // No path to classify: force the git channel, conservatively.
      pendingSignal = true;
      schedule();
      return;
    }
    const normalized = filename.toString();
    if (gitPrefix && normalized.startsWith(`${gitPrefix}/`)) {
      const inGit = normalized.slice(gitPrefix.length + 1);
      if (isSignalGitPath(inGit)) {
        pendingSignal = true;
        schedule();
      }
      return;
    }
    // Every worktree path accumulates for the burst's classification —
    // policy (ignored vs git-relevant) is decided ONCE per fire, by git.
    pendingPaths.add(normalized);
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
        pendingSignal = true;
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
