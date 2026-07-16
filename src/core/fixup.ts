import { DIFF_PREFIX_ARGS, runGitText } from "./gitRunner";
import type { Commit } from "./types";

/**
 * lazygit's find-base-commit-for-fixup (fixup_helper.go), ported for the
 * STAGED changes only — the verbs the result feeds (`A` amend-into, `f`
 * fixup) both consume the index, so an unstaged fallback would find a base
 * the user can't act on yet. (lazygit falls back to unstaged and offers to
 * stage everything; deliberate divergence, recorded.)
 *
 * Algorithm: diff the index against HEAD with ZERO context; hunks containing
 * deleted lines blame the deleted range at HEAD (those lines' last owners are
 * the base); hunks with ONLY added lines blame the two neighbor lines — an
 * insertion "between" a commit's lines belongs to it only when both sides
 * agree (a disagreement picks the NEWER side, lazygit's rule). Exactly one
 * surviving candidate wins; several are reported, with fixup!-chain
 * duplicates collapsed first.
 */

export interface FixupBaseResult {
  sha: string;
  /** Both hunk kinds existed: the added-only ones were ignored (lazygit's
   *  warning) — the caller confirms before jumping. */
  addedHunksIgnored: boolean;
}

interface DiffHunk {
  /** OLD-side path (what HEAD knows; renames/deletions blame this). */
  filename: string;
  /** OLD-side start line (1-based; 0 for a pure insertion at file start). */
  startLine: number;
  /** Deleted lines when > 0; otherwise the hunk is added-only. */
  deletedLines: number;
}

/** Parse `diff -U0` output into deleted-line hunks and added-only hunks.
 *  The header's OLD-side position is all blame needs; with -U0 the position
 *  maps exactly (no context skew). */
export function parseZeroContextDiff(diff: string): {
  deleted: DiffHunk[];
  addedOnly: DiffHunk[];
} {
  const deleted: DiffHunk[] = [];
  const addedOnly: DiffHunk[] = [];
  const header = /^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/;

  let filename = "";
  let current: { startLine: number; deletedLines: number; addedLines: number } | null = null;
  const finish = () => {
    if (current) {
      if (current.deletedLines > 0) {
        deleted.push({
          filename,
          startLine: current.startLine,
          deletedLines: current.deletedLines,
        });
      } else if (current.addedLines > 0) {
        addedOnly.push({ filename, startLine: current.startLine, deletedLines: 0 });
      }
    }
    current = null;
  };

  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git")) {
      finish();
    } else if (current === null && line.startsWith("--- ")) {
      // "--- a/path" (DIFF_PREFIX_ARGS pins the a/ prefix; quotepath=false
      // keeps non-ASCII literal). A trailing tab appears when the name has
      // spaces. "--- /dev/null" = a staged NEW file; kept verbatim so the
      // caller can refuse it with a real message instead of blaming garbage.
      filename = line.startsWith("--- /dev/null")
        ? "/dev/null"
        : line.slice("--- a/".length).replace(/\t$/, "");
    } else if (header.test(line)) {
      finish();
      const start = Number(header.exec(line)![1]);
      current = { startLine: start, deletedLines: 0, addedLines: 0 };
    } else if (current && line.startsWith("-")) {
      current.deletedLines += 1;
    } else if (current && line.startsWith("+")) {
      current.addedLines += 1;
    }
  }
  finish();
  return { deleted, addedOnly };
}

/** First token of each `blame -l` line: the owning sha. A leading `^` marks a
 *  BOUNDARY commit (the root) — and it does not merely prefix the hash, it
 *  DISPLACES a character (39 hex chars follow), so consumers must match by
 *  prefix, never equality (an edge lazygit trips on). */
function blameShas(blameOutput: string): string[] {
  return blameOutput
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split(" ")[0]!.replace(/^\^/, ""));
}

/** Find a commit by blame sha — PREFIX match, because boundary shas are one
 *  character short (see blameShas). */
function commitIndexBySha(commits: readonly Commit[], sha: string): number {
  return commits.findIndex((commit) => commit.hash.startsWith(sha));
}

async function blameRange(
  root: string,
  filename: string,
  startLine: number,
  lines: number,
): Promise<string[]> {
  const out = await runGitText(
    ["blame", "-l", `-L${startLine},+${lines}`, "HEAD", "--", filename],
    { cwd: root },
  );
  return blameShas(out);
}

/** Subject with every fixup!/squash!/amend! prefix peeled; flags whether any
 *  was present (lazygit's IsFixupCommit, incl. repeated prefixes). */
export function peelFixupSubject(subject: string): { base: string; isFixup: boolean } {
  let base = subject;
  let isFixup = false;
  for (;;) {
    const match = /^(?:fixup! |squash! |amend! )(.*)$/.exec(base);
    if (!match) {
      return { base, isFixup };
    }
    base = match[1]!;
    isFixup = true;
  }
}

/** Drop candidates that are fixup! commits FOR the oldest candidate — they
 *  pile onto the same base and shouldn't count as ambiguity. (When the oldest
 *  is itself a fixup, nothing is dropped — lazygit's rule.) */
function collapseFixupChains(candidates: Commit[]): Commit[] {
  if (candidates.length <= 1) {
    return candidates;
  }
  const oldest = peelFixupSubject(candidates[candidates.length - 1]!.subject);
  if (oldest.isFixup) {
    return candidates;
  }
  return candidates.filter((commit, index) => {
    if (index === candidates.length - 1) {
      return true;
    }
    const peeled = peelFixupSubject(commit.subject);
    return !(peeled.isFixup && peeled.base === oldest.base);
  });
}

/**
 * Find the commit the STAGED changes belong to. `commits` is the commits
 * panel's list (newest first) — a blamed sha outside it (merged away, or past
 * the panel's load window) is reported rather than guessed at.
 */
export async function findFixupBase(
  root: string,
  commits: readonly Commit[],
): Promise<FixupBaseResult | { error: string }> {
  const diff = await runGitText(
    [...DIFF_PREFIX_ARGS, "diff", "--cached", "-U0", "--ignore-submodules=all", "HEAD", "--"],
    { cwd: root },
  );
  if (diff.trim() === "") {
    return { error: "nothing staged — stage the changes to find their base" };
  }
  const { deleted, addedOnly } = parseZeroContextDiff(diff);
  if (deleted.some((hunk) => hunk.filename === "/dev/null")) {
    // Impossible shape (a deletion needs an old side), but refuse rather
    // than blame a literal /dev/null if a parser edge ever produces it.
    return { error: "could not parse the staged diff" };
  }

  const shas = new Set<string>();
  let addedHunksIgnored = false;

  if (deleted.length > 0) {
    // Deleted lines name their owners directly; when added-only hunks ALSO
    // exist they are ignored (their neighbor heuristic is weaker) — lazygit
    // warns about exactly this.
    addedHunksIgnored = addedOnly.length > 0;
    for (const hunk of deleted) {
      for (const sha of await blameRange(root, hunk.filename, hunk.startLine, hunk.deletedLines)) {
        shas.add(sha);
      }
    }
  } else if (addedOnly.length > 0) {
    for (const hunk of addedOnly) {
      if (hunk.filename === "/dev/null") {
        return { error: "a staged NEW file has no base commit — commit it instead" };
      }
      const neighbors: string[] = [];
      if (hunk.startLine > 0) {
        neighbors.push(...(await blameRange(root, hunk.filename, hunk.startLine, 1)));
      }
      // The line after the insertion point. Off the end of the file = blame
      // errors; with a before-neighbor that's fine (end-of-file appends),
      // without one the hunk spans the whole file and nothing anchors it.
      try {
        neighbors.push(...(await blameRange(root, hunk.filename, hunk.startLine + 1, 1)));
      } catch {
        if (hunk.startLine === 0) {
          return { error: "a hunk rewrites the whole file — no neighbors to anchor a base" };
        }
        // End-of-file append with a before-neighbor: that one anchors it.
      }
      if (neighbors.length === 2 && neighbors[0] !== neighbors[1]) {
        // Disagreeing neighbors: the NEWER commit wins (insertions between
        // two commits' lines belong to the later edit) — lazygit's rule.
        const index0 = commitIndexBySha(commits, neighbors[0]!);
        const index1 = commitIndexBySha(commits, neighbors[1]!);
        if (index0 < 0 && index1 < 0) {
          return { error: "base commit is not in the commits panel (merged or too old)" };
        }
        const winner =
          index0 < 0
            ? neighbors[1]!
            : index1 < 0
              ? neighbors[0]!
              : index0 < index1
                ? neighbors[0]!
                : neighbors[1]!;
        shas.add(winner);
      } else if (neighbors.length > 0) {
        shas.add(neighbors[0]!);
      }
    }
  } else {
    return { error: "nothing staged — stage the changes to find their base" };
  }

  if (shas.size === 0) {
    return { error: "no base commit found for the staged changes" };
  }

  // Resolve against the panel's commits, PANEL ORDER (newest first).
  // Prefix matching throughout: boundary shas are 39 chars (see blameShas).
  const shaList = [...shas];
  const candidates = commits.filter((commit) => shaList.some((sha) => commit.hash.startsWith(sha)));
  const unmatched = shaList.filter((sha) => !commits.some((commit) => commit.hash.startsWith(sha)));
  if (unmatched.length > 0) {
    return { error: "base commit is not in the commits panel (merged or too old)" };
  }
  const collapsed = collapseFixupChains(candidates);
  if (collapsed.length > 1) {
    const listed = collapsed
      .slice(0, 4)
      .map((commit) => `${commit.shortHash} ${commit.subject}`)
      .join(" · ");
    return { error: `staged changes span ${collapsed.length} commits: ${listed}` };
  }
  return { sha: collapsed[0]!.hash, addedHunksIgnored };
}
