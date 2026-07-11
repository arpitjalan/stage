import { GitError, runGitText } from "./gitRunner";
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
// per-keystroke branch previews). Small LRU-ish cap; keys are `root:ref`.
const logCache = new Map<string, { oid: string; commits: Commit[] }>();
const LOG_CACHE_MAX = 24;

async function resolveOid(root: string, ref: string) {
  try {
    return (await runGitText(["rev-parse", "--verify", ref], { cwd: root })).trim();
  } catch {
    return null; // Empty repo or unknown ref; skip caching.
  }
}

/** Load recent commits for the commits panel (or any ref for branch previews). */
export async function loadCommits(root: string, ref?: string, limit = 300): Promise<Commit[]> {
  const cacheKey = `${root}:${ref ?? "HEAD"}:${limit}`;
  const oid = await resolveOid(root, ref ?? "HEAD");
  if (oid) {
    const cached = logCache.get(cacheKey);
    if (cached && cached.oid === oid) {
      return cached.commits;
    }
  }

  const format = `${["%H", "%h", "%cr", "%s"].join("%x0a")}%x00`;
  try {
    const raw = await runGitText(
      ["log", `--format=${format}`, "-n", String(limit), ...(ref ? [ref] : []), "--"],
      { cwd: root },
    );

    const commits = raw
      .split(RECORD_SEP)
      .map((record) => (record.startsWith("\n") ? record.slice(1) : record))
      .filter(Boolean)
      .flatMap((record) => {
        const [hash, shortHash, date, subject] = record.split(FIELD_SEP);
        if (!hash || !shortHash) {
          return [];
        }
        return [{ hash, shortHash, date: date ?? "", subject: subject ?? "" }];
      });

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
export async function loadCommitDetails(root: string, hash: string): Promise<CommitDetails> {
  // NUL separators with the free-form %B body LAST: bodies may contain any byte
  // except NUL, so this cannot truncate or fracture.
  const format = ["%H", "%an", "%ae", "%cD", "%B"].join("%x00");
  const raw = await runGitText(["show", "-s", `--format=${format}`, hash], { cwd: root });
  const [fullHash, author, email, date, ...bodyParts] = raw.split("\0");
  return {
    hash: fullHash?.trim() ?? hash,
    author: author ?? "",
    email: email ?? "",
    date: date ?? "",
    body: bodyParts.join("\0").trimEnd(),
  };
}
