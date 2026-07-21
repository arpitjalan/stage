import { runGit, runGitText } from "./gitRunner";
import { parseDelimited } from "./parse";
import type { Branch } from "./types";

// NUL fields / newline records: ref names and generated dates cannot contain
// either byte, unlike %x1f which may appear in commit subjects.
const FIELD_SEP = "\0";

/** Load local branches, most recently committed first (like lazygit). */
export async function loadBranches(root: string): Promise<Branch[]> {
  const format = [
    "%(HEAD)",
    "%(refname:short)",
    "%(upstream:short)",
    "%(upstream:track)",
    "%(committerdate:relative)",
  ].join("%00");

  const raw = await runGitText(
    ["for-each-ref", "refs/heads", "--sort=-committerdate", `--format=${format}`],
    { cwd: root },
  );

  const branches = parseDelimited(raw, "\n", FIELD_SEP).flatMap(
    ([head, name, upstream, track, date]) => {
      if (!name || date === undefined) {
        return [];
      }
      return [
        {
          name,
          isHead: head === "*",
          upstream: upstream || undefined,
          track: parseTrack(track),
          date,
        },
      ];
    },
  );

  if (branches.some((branch) => branch.isHead)) {
    return branches;
  }
  // No ref claimed HEAD: either HEAD is detached, or it is on an unborn branch.
  // Without a stand-in row the "*" marker would just disappear with nothing
  // saying why, and nothing would offer the way back.
  const standIn = await syntheticHeadBranch(root);
  return standIn ? [standIn, ...branches] : branches;
}

/**
 * The synthetic row standing in for a HEAD no ref reported: the current branch
 * when it is UNBORN (for-each-ref omits a ref with no commit), or the resolved
 * label when HEAD is truly detached.
 */
async function syntheticHeadBranch(root: string): Promise<Branch | null> {
  // The question that splits the two cases. On an unborn HEAD — a fresh init,
  // or `checkout --orphan` while other branches exist — HEAD is on a branch
  // that simply has no commit yet, and symbolic-ref still names it (exit 0).
  const symbolic = await runGit(["symbolic-ref", "-q", "--short", "HEAD"], {
    cwd: root,
    acceptExitCodes: [0, 1],
  });
  if (symbolic.exitCode === 0) {
    // NOT detached, and no `log -1` — an unborn HEAD has no commit to date.
    const name = symbolic.stdout.trim();
    return name ? { name, isHead: true, unborn: true, date: "" } : null;
  }

  const [short = "", date = ""] = (
    await runGitText(["log", "-1", "--format=%h%x00%cr", "HEAD"], { cwd: root })
  )
    .trim()
    .split("\0");

  // git labels a tag checkout "HEAD detached at v1.0" rather than at a sha;
  // --exact-match is that lookup as plumbing (128 = HEAD is not exactly a tag).
  // Purely cosmetic, so ANY failure falls back to the sha rather than throwing:
  // this runs inside the panel refresh, where an exception would blank status,
  // files, and commits too over a label.
  const label = (await describeExactTag(root)) ?? short;
  return label ? { name: label, isHead: true, detached: true, date } : null;
}

async function describeExactTag(root: string): Promise<string | null> {
  try {
    const described = await runGit(["describe", "--tags", "--exact-match", "HEAD"], {
      cwd: root,
      acceptExitCodes: [0, 128],
    });
    return described.exitCode === 0 ? described.stdout.trim() || null : null;
  } catch {
    return null;
  }
}

/** A detected base branch: its fully-qualified ref (an unambiguous rev) plus
 *  the short name the UI shows and compares against the current branch. */
export interface BaseBranch {
  ref: string;
  shortName: string;
}

// Preference order: a LOCAL main/master is the base if present, else the
// remote-tracking origin/main|master a fresh clone carries. First existing wins.
const BASE_CANDIDATES: readonly BaseBranch[] = [
  { ref: "refs/heads/main", shortName: "main" },
  { ref: "refs/heads/master", shortName: "master" },
  { ref: "refs/remotes/origin/main", shortName: "origin/main" },
  { ref: "refs/remotes/origin/master", shortName: "origin/master" },
];

/**
 * The repo's base branch (lazygit's "main branches" heuristic), or null when
 * none of the conventional names exist. Existence is `show-ref --verify`'s exit
 * code (0 present / 1 absent), never parsed output. The caller decides whether
 * the CURRENT branch already IS the base by comparing shortName.
 */
export async function findBaseBranch(root: string): Promise<BaseBranch | null> {
  for (const candidate of BASE_CANDIDATES) {
    const result = await runGit(["show-ref", "--verify", "--quiet", candidate.ref], {
      cwd: root,
      acceptExitCodes: [0, 1], // 1 = the ref does not exist
    });
    if (result.exitCode === 0) {
      return candidate;
    }
  }
  return null;
}

/** Parse `%(upstream:track)` text like "[ahead 1, behind 2]" or "[gone]". */
function parseTrack(raw: string | undefined): Branch["track"] {
  if (!raw) {
    return undefined;
  }
  if (raw.includes("gone")) {
    return { ahead: 0, behind: 0, gone: true };
  }
  const ahead = Number(/ahead (\d+)/.exec(raw)?.[1] ?? 0);
  const behind = Number(/behind (\d+)/.exec(raw)?.[1] ?? 0);
  if (ahead === 0 && behind === 0) {
    return undefined;
  }
  return { ahead, behind, gone: false };
}
