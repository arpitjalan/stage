import { GitError, runGitText } from "./gitRunner";
import { parseDelimited } from "./parse";
import type { Commit, CommitDetails } from "./types";

// Records are NUL-separated (%x00 — a byte that cannot appear inside a commit
// object) and fields newline-separated (none of these fields can contain a
// newline: %s is the first message line, %h/%H/%cr are generated). Fancier
// control-byte separators like %x1f are NOT safe — commit messages may legally
// contain them, and a crafted subject would fracture parsing.
const RECORD_SEP = "\0";
const FIELD_SEP = "\n";

// Refreshes fire on every save, but `git log` output only changes when the
// queried ref moves — cache by resolved oid (covers both the commits panel and
// per-keystroke branch previews). Small LRU-ish cap; keys are
// `root:ref:limit:follow:pathspec` (the path filter fields last so an embedded
// `:` in a path cannot collide with an earlier field).
const logCache = new Map<string, { oid: string; commits: Commit[] }>();
const LOG_CACHE_MAX = 24;

/** Scope the commits panel to a pathspec (lazygit's <c-s> "filter by path"). */
export interface LogPathFilter {
  pathspec: string;
  /** True only when pathspec is a single tracked file (rename following). */
  follow: boolean;
}

async function resolveOid(root: string, ref: string, signal?: AbortSignal) {
  try {
    return (
      await runGitText(["rev-parse", "--verify", ref], { cwd: root, dedupe: true, signal })
    ).trim();
  } catch {
    return null; // Empty repo or unknown ref; skip caching.
  }
}

/** Load recent commits for the commits panel (or any ref for branch previews). */
export async function loadCommits(
  root: string,
  ref?: string,
  limit = 300,
  signal?: AbortSignal,
  filter?: LogPathFilter,
): Promise<Commit[]> {
  const cacheKey = `${root}:${ref ?? "HEAD"}:${limit}:${
    filter ? (filter.follow ? "F" : "p") : "-"
  }:${filter?.pathspec ?? ""}`;
  const oid = await resolveOid(root, ref ?? "HEAD", signal);
  if (oid) {
    const cached = logCache.get(cacheKey);
    if (cached && cached.oid === oid) {
      return cached.commits;
    }
  }

  // %P (space-separated parent hashes) and %aN (author name) feed the commit
  // graph; neither can contain a newline inside a commit object. %s stays LAST —
  // it is the only free-form field. --topo-order groups each branch's commits
  // together (lazygit's git.log.order default), which is what keeps graph lanes
  // from weaving; it applies to previews too so there is one ordering story.
  const format = `${["%H", "%h", "%cr", "%P", "%aN", "%s"].join("%x0a")}%x00`;
  try {
    const raw = await runGitText(
      [
        "log",
        "--topo-order",
        `--format=${format}`,
        "-n",
        String(limit),
        ...(ref ? [ref] : []),
        // --follow must precede the `--`; the pathspec follows it. --follow is
        // only meaningful (and only correct) for a single tracked file, which
        // the caller vouches for via filter.follow.
        ...(filter?.follow ? ["--follow"] : []),
        "--",
        ...(filter ? [filter.pathspec] : []),
      ],
      { cwd: root, dedupe: true, signal },
    );

    const commits = parseDelimited(raw, RECORD_SEP, FIELD_SEP).flatMap(
      ([hash, shortHash, date, parents, author, subject]) => {
        if (!hash || !shortHash) {
          return [];
        }
        return [
          {
            hash,
            shortHash,
            date: date ?? "",
            subject: subject ?? "",
            parents: parents ? parents.split(" ") : [],
            author: author ?? "",
          },
        ];
      },
    );

    if (oid) {
      logCache.set(cacheKey, { oid, commits });
      if (logCache.size > LOG_CACHE_MAX) {
        const oldest = logCache.keys().next().value;
        if (oldest !== undefined) {
          logCache.delete(oldest);
        }
      }
    }
    return commits;
  } catch (error) {
    // A freshly initialized repo has no HEAD yet; treat that as an empty history.
    if (error instanceof GitError && error.exitCode === 128) {
      return [];
    }
    throw error;
  }
}

/** Load full metadata for one commit shown above its patch in the main pane. */
export async function loadCommitDetails(
  root: string,
  hash: string,
  signal?: AbortSignal,
): Promise<CommitDetails> {
  // NUL separators with the free-form %B body LAST: bodies may contain any byte
  // except NUL, so this cannot truncate or fracture.
  const format = ["%H", "%an", "%ae", "%cD", "%B"].join("%x00");
  const raw = await runGitText(["show", "-s", `--format=${format}`, hash], {
    cwd: root,
    dedupe: true,
    signal,
  });
  const [fullHash, author, email, date, ...bodyParts] = raw.split("\0");
  return {
    hash: fullHash?.trim() ?? hash,
    author: author ?? "",
    email: email ?? "",
    date: date ?? "",
    body: bodyParts.join("\0").trimEnd(),
  };
}
