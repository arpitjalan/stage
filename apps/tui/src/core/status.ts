import fs from "node:fs";
import { runGitText } from "./gitRunner";
import type { BranchHeader, FileStats, StatusEntry, StatusModel } from "./types";

const EMPTY_BRANCH: BranchHeader = {
  head: "(unknown)",
  detached: false,
  ahead: 0,
  behind: 0,
};

/**
 * Parse `git status --porcelain=v2 -z --branch` output. With -z every record is
 * NUL-terminated, and rename records ("2 ...") are followed by one extra NUL-separated
 * token holding the original path.
 */
function parseStatusPorcelainV2(raw: string): {
  branch: BranchHeader;
  entries: StatusEntry[];
  droppedRecords: number;
} {
  const branch: BranchHeader = { ...EMPTY_BRANCH };
  const entries: StatusEntry[] = [];
  // A record we cannot parse must not vanish silently: an entry missing from
  // the sidebar reads as "no changes", and a discard-all could then lose work
  // the user never saw. The count surfaces as a notice.
  let droppedRecords = 0;
  const tokens = raw.split("\0");

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token) {
      continue;
    }

    if (token.startsWith("# ")) {
      const header = token.slice(2);
      if (header.startsWith("branch.head ")) {
        branch.head = header.slice("branch.head ".length);
        branch.detached = branch.head === "(detached)";
      } else if (header.startsWith("branch.upstream ")) {
        branch.upstream = header.slice("branch.upstream ".length);
      } else if (header.startsWith("branch.ab ")) {
        const match = /\+(\d+) -(\d+)/.exec(header);
        branch.ahead = Number(match?.[1] ?? 0);
        branch.behind = Number(match?.[2] ?? 0);
      }
      continue;
    }

    const kind = token[0];
    if (kind === "1") {
      // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
      const fields = splitFields(token, 8);
      if (fields) {
        entries.push({
          path: fields.rest,
          index: fields.parts[1]![0]!,
          worktree: fields.parts[1]![1]!,
          isUntracked: false,
          isUnmerged: false,
        });
      } else {
        droppedRecords += 1;
      }
    } else if (kind === "2") {
      // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path> NUL <origPath>
      const fields = splitFields(token, 9);
      if (fields) {
        const origPath = tokens[index + 1];
        index += 1;
        entries.push({
          path: fields.rest,
          origPath: origPath || undefined,
          index: fields.parts[1]![0]!,
          worktree: fields.parts[1]![1]!,
          isUntracked: false,
          isUnmerged: false,
        });
      } else {
        droppedRecords += 1;
      }
    } else if (kind === "u") {
      // u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
      const fields = splitFields(token, 10);
      if (fields) {
        entries.push({
          path: fields.rest,
          index: fields.parts[1]![0]!,
          worktree: fields.parts[1]![1]!,
          isUntracked: false,
          isUnmerged: true,
        });
      } else {
        droppedRecords += 1;
      }
    } else if (kind === "?") {
      entries.push({
        path: token.slice(2),
        index: ".",
        worktree: "?",
        isUntracked: true,
        isUnmerged: false,
      });
    }
    // "!" (ignored) entries are not requested and not shown.
  }

  return { branch, entries, droppedRecords };
}

/** Split one status record into its first `count` space-separated fields plus the path rest. */
function splitFields(token: string, count: number) {
  const parts: string[] = [];
  let cursor = 0;
  for (let field = 0; field < count; field += 1) {
    const next = token.indexOf(" ", cursor);
    if (next === -1) {
      return null;
    }
    parts.push(token.slice(cursor, next));
    cursor = next + 1;
  }
  return { parts, rest: token.slice(cursor) };
}

/** Parse `git diff --numstat -z` output into per-path add/delete counts. */
export function parseNumstat(raw: string, into: Map<string, FileStats>) {
  // -z numstat: "<adds>\t<dels>\t<path>\0" or for renames "<adds>\t<dels>\t\0<old>\0<new>\0".
  const tokens = raw.split("\0");
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token) {
      continue;
    }
    const [adds, dels, ...pathParts] = token.split("\t");
    if (adds === undefined || dels === undefined) {
      continue;
    }
    // Paths may legally contain tabs; -z numstat does not quote them.
    let path = pathParts.join("\t");
    if (path === "") {
      // Rename record: old path then new path follow as separate tokens.
      index += 2;
      path = tokens[index] ?? "";
    }
    if (!path) {
      continue;
    }
    // "-" marks binary files; anything else must be a clean integer — one NaN
    // would poison the running total via += below.
    const additions = adds === "-" ? 0 : Number.parseInt(adds, 10);
    const deletions = dels === "-" ? 0 : Number.parseInt(dels, 10);
    if (Number.isNaN(additions) || Number.isNaN(deletions)) {
      continue;
    }
    const existing = into.get(path);
    if (existing) {
      existing.additions += additions;
      existing.deletions += deletions;
    } else {
      into.set(path, { additions, deletions });
    }
  }
}

/** Load the full working-tree status model, including hunk-style per-file numstats. */
export async function loadStatus(root: string): Promise<StatusModel> {
  // dedupe: a watcher burst + a manual refresh can fire loadStatus twice at
  // once; identical concurrent reads then share one process each.
  const [statusRaw, unstagedNumstat, stagedNumstat] = await Promise.all([
    runGitText(
      ["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all", "--no-renames"],
      { cwd: root, dedupe: true },
    ),
    runGitText(["diff", "--numstat", "-z", "--no-ext-diff", "--no-renames"], {
      cwd: root,
      dedupe: true,
    }),
    runGitText(["diff", "--numstat", "-z", "--no-ext-diff", "--staged", "--no-renames"], {
      cwd: root,
      dedupe: true,
    }),
  ]);

  const { branch, entries, droppedRecords } = parseStatusPorcelainV2(statusRaw);
  const statsByPath = new Map<string, FileStats>();
  parseNumstat(unstagedNumstat, statsByPath);
  parseNumstat(stagedNumstat, statsByPath);

  // Untracked files have no numstat; count their lines as additions so the sidebar
  // reads like hunk's (which synthesizes no-index patches for untracked files).
  pruneUntrackedLineCache(
    new Set(entries.filter((entry) => entry.isUntracked).map((entry) => `${root}/${entry.path}`)),
  );
  const uncounted = entries.filter((entry) => entry.isUntracked && !statsByPath.has(entry.path));
  // Chunked: a huge untracked tree must not fan out thousands of concurrent
  // fs.stat calls per watcher refresh (EMFILE / event-loop stall).
  for (let start = 0; start < uncounted.length; start += UNTRACKED_COUNT_CONCURRENCY) {
    await Promise.all(
      uncounted.slice(start, start + UNTRACKED_COUNT_CONCURRENCY).map(async (entry) => {
        const lines = await countUntrackedLines(`${root}/${entry.path}`);
        if (lines !== null) {
          statsByPath.set(entry.path, { additions: lines, deletions: 0 });
        }
      }),
    );
  }

  return { branch, entries, statsByPath, droppedRecords };
}

// Refreshes fire on every save; unchanged untracked files must not be re-read
// and re-counted each time. Keyed by absolute path, validated by size+mtime.
const untrackedLineCache = new Map<string, { size: number; mtimeMs: number; lines: number }>();
const MAX_COUNTED_FILE_SIZE = 1024 * 1024;
const UNTRACKED_COUNT_CONCURRENCY = 64;

/** Evict entries for paths no longer untracked so the cache tracks the live set. */
function pruneUntrackedLineCache(liveAbsolutePaths: Set<string>) {
  for (const key of untrackedLineCache.keys()) {
    if (!liveAbsolutePaths.has(key)) {
      untrackedLineCache.delete(key);
    }
  }
}

/** Count a file's lines for the sidebar stat, cached by size+mtime. */
async function countUntrackedLines(absolutePath: string): Promise<number | null> {
  try {
    const stat = await fs.promises.stat(absolutePath);
    if (!stat.isFile() || stat.size > MAX_COUNTED_FILE_SIZE) {
      return null;
    }
    const cached = untrackedLineCache.get(absolutePath);
    if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
      return cached.lines;
    }

    const text = await Bun.file(absolutePath).text();
    // Count newlines without allocating a per-line array.
    let lines = 0;
    let cursor = text.indexOf("\n");
    while (cursor !== -1) {
      lines += 1;
      cursor = text.indexOf("\n", cursor + 1);
    }
    if (text.length > 0 && !text.endsWith("\n")) {
      lines += 1;
    }

    untrackedLineCache.set(absolutePath, { size: stat.size, mtimeMs: stat.mtimeMs, lines });
    return lines;
  } catch {
    // Binary or unreadable file: leave stats blank.
    return null;
  }
}

/**
 * Shared definition of staged/unstaged/untracked — the commit gate and the
 * status header derive from this one predicate so they cannot disagree.
 */
export function statusCounts(entries: StatusEntry[]) {
  let staged = 0;
  let unstaged = 0;
  let untracked = 0;
  for (const entry of entries) {
    if (entry.isUntracked) {
      untracked += 1;
      continue;
    }
    if (entry.index !== ".") {
      staged += 1;
    }
    if (entry.worktree !== ".") {
      unstaged += 1;
    }
  }
  return { staged, unstaged, untracked };
}

/** Sort entries the way lazygit lists them: unmerged, then tracked changes, then untracked. */
export function sortStatusEntries(entries: StatusEntry[]) {
  return [...entries].sort((left, right) => {
    const rank = (entry: StatusEntry) => (entry.isUnmerged ? 0 : entry.isUntracked ? 2 : 1);
    const rankDelta = rank(left) - rank(right);
    if (rankDelta !== 0) {
      return rankDelta;
    }
    return left.path.localeCompare(right.path);
  });
}
