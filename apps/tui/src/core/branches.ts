import { checkedRev, revArgs, runGit, runGitText } from "./gitRunner";
import { parseDelimited } from "./parse";
import { loadCheckoutOrder } from "./reflog";
import type { Branch } from "./types";

// NUL fields / newline records: ref names and generated dates cannot contain
// either byte, unlike %x1f which may appear in commit subjects.
const FIELD_SEP = "\0";

/** lazygit's three local-branch orders (its `s` menu, git.localBranchSortOrder). */
export type BranchSort = "recency" | "alphabetical" | "date";

export const BRANCH_SORTS: readonly BranchSort[] = ["recency", "alphabetical", "date"];

/** for-each-ref's part. recency shares date's ref order and is REORDERED
 *  below — lazygit's mapping (branch_loader.go), not a coincidence. */
const BRANCH_SORT_ARGS: Record<BranchSort, string> = {
  recency: "-committerdate",
  date: "-committerdate",
  alphabetical: "refname",
};

/** Load local branches. Default `date` = most recently committed first. */
export async function loadBranches(root: string, sort: BranchSort = "date"): Promise<Branch[]> {
  const format = [
    "%(HEAD)",
    "%(refname:short)",
    "%(upstream:short)",
    "%(upstream:track)",
    "%(committerdate:relative)",
  ].join("%00");

  const raw = await runGitText(
    ["for-each-ref", "refs/heads", `--sort=${BRANCH_SORT_ARGS[sort]}`, `--format=${format}`],
    { cwd: root },
  );

  const parsed = parseDelimited(raw, "\n", FIELD_SEP).flatMap(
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

  const branches = sort === "recency" ? await byCheckoutRecency(root, parsed) : parsed;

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
 * lazygit's recency order: branches HEAD has checked out, most recent first,
 * then everything the reflog never names. The tail sorts ALPHABETICALLY, not
 * by date — lazygit's own reason is determinism, and a stable tail also stops
 * new commits from shuffling rows the user has not visited.
 */
async function byCheckoutRecency(root: string, branches: Branch[]): Promise<Branch[]> {
  const reflogOrder = await loadCheckoutOrder(root);
  if (reflogOrder.length === 0) {
    return branches;
  }
  // HEAD leads, unconditionally (lazygit moves it to 0 in every mode). Without
  // this a branch RENAMED since its checkout has no reflog entry under its
  // current name and would drop into the alphabetical tail — the branch you are
  // standing on, sorted last. Review-caught.
  const head = branches.find((branch) => branch.isHead);
  const order = head ? [head.name, ...reflogOrder] : reflogOrder;
  const byName = new Map(branches.map((branch) => [branch.name, branch]));
  const recent: Branch[] = [];
  for (const name of order) {
    const branch = byName.get(name);
    if (branch) {
      recent.push(branch);
      byName.delete(name);
    }
  }
  const rest = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  return [...recent, ...rest];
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

/**
 * The base branch the current HEAD forks from — lazygit's rebase-menu base
 * detection (main_branches.go `determineMainBranches` + `GetMergeBase`, plus
 * branch_loader.go `GetBaseBranch`), returning the full refname or null.
 *
 * Distinct from findBaseBranch (a plain existence check of the conventional
 * refs): this WALKS history. It resolves each candidate's real ref, finds the
 * merge-base HEAD shares with them, then names the candidate ref that CONTAINS
 * that base — so a HEAD that forked before an unrelated `master` also exists
 * still resolves to the branch it actually descends from. All plumbing (no
 * locale-dependent prose); a read, so NOT enqueued.
 */
export async function detectBaseBranch(root: string): Promise<string | null> {
  // lazygit's default git.mainBranches, in its order. A config.json key can
  // override this list later (the design's Phase 1 note); hardcoded for now.
  const candidates = ["master", "main"];
  const resolved: string[] = [];
  for (const name of candidates) {
    const ref = await resolveMainBranch(root, name);
    if (ref) {
      resolved.push(ref);
    }
  }
  if (resolved.length === 0) {
    return null;
  }

  // merge-base HEAD against EVERY resolved ref: git returns the base of the
  // closest one. No common history (a freshly-orphaned HEAD) is a normal
  // outcome, not an error — lazygit ignores this failure too. (1 = no merge
  // base found, with no output.)
  const mergeBase = (
    await runGit(["merge-base", "HEAD", ...resolved], { cwd: root, acceptExitCodes: [0, 1] })
  ).stdout.trim();
  if (mergeBase === "") {
    return null;
  }

  // The resolved ref that CONTAINS the merge base is the base branch. Passing
  // the resolved refs as patterns limits the scan to them; %(refname) is the
  // full ref. First line wins (lazygit's SplitN(..., 2)[0]).
  const contained = await runGitText(
    ["for-each-ref", "--contains", mergeBase, "--format=%(refname)", ...resolved],
    { cwd: root },
  );
  const first = contained
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean);
  return first ?? null;
}

/** Strip the ref namespace for display (refs/heads/main → main). */
function shortBaseName(ref: string): string {
  return ref.replace(/^refs\/heads\//, "").replace(/^refs\/remotes\//, "");
}

/**
 * The full commit hashes on the current branch but NOT on its base branch —
 * the range `*` selects in the commits panel (lazygit's
 * selectCommitsOfCurrentBranch). null when no base branch resolves; an empty
 * Set when HEAD is not ahead of the base (distinct from null: null = no base,
 * empty = nothing ahead). `base` is the base branch's display name. Uncapped —
 * ahead-counts are small and the visible list is already capped. A read
 * (rev-list, no locale-dependent prose), so NOT enqueued.
 */
export async function branchCommitHashes(
  root: string,
): Promise<{ hashes: Set<string>; base: string } | null> {
  const base = await detectBaseBranch(root);
  if (base === null) {
    return null;
  }
  const raw = await runGitText(["rev-list", "HEAD", `^${base}`], { cwd: root });
  const hashes = new Set(
    raw
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean),
  );
  return { hashes, base: shortBaseName(base) };
}

/**
 * Resolve one main-branch candidate to a real ref, first hit wins (lazygit's
 * per-candidate goroutine): the local branch's configured upstream, else the
 * remote-tracking `origin/<name>` a fresh clone carries, else a purely-local
 * `<name>`. All three probed by exit code, never parsed output. null = none of
 * the forms resolved, so the candidate is dropped.
 */
async function resolveMainBranch(root: string, name: string): Promise<string | null> {
  // The local branch's upstream. --symbolic-full-name prints the REF (e.g.
  // refs/remotes/origin/main), not a sha; no --quiet, matching lazygit — a
  // missing branch or unset upstream exits 128, which just moves to the next
  // form.
  const upstream = await runGit(["rev-parse", "--symbolic-full-name", `${name}@{u}`], {
    cwd: root,
    acceptExitCodes: [0, 128],
  });
  if (upstream.exitCode === 0 && upstream.stdout.trim() !== "") {
    return upstream.stdout.trim();
  }
  const originRef = `refs/remotes/origin/${name}`;
  const origin = await runGit(["rev-parse", "--verify", "--quiet", originRef], {
    cwd: root,
    acceptExitCodes: [0, 1], // 1 = the ref does not exist
  });
  if (origin.exitCode === 0) {
    return originRef;
  }
  const headsRef = `refs/heads/${name}`;
  const heads = await runGit(["rev-parse", "--verify", "--quiet", headsRef], {
    cwd: root,
    acceptExitCodes: [0, 1],
  });
  return heads.exitCode === 0 ? headsRef : null;
}

/**
 * Whether `rev` is an ancestor of HEAD (still contained in the current branch),
 * via `merge-base --is-ancestor` exit codes — the mark-rebase-base validation.
 * A rewritten-away mark exits 1; an unresolvable one exits 128 → treated as
 * gone. Plumbing, never parsed prose; a read, so NOT enqueued.
 */
export async function isAncestorOfHead(root: string, rev: string): Promise<boolean> {
  const result = await runGit(["merge-base", "--is-ancestor", rev, "HEAD"], {
    cwd: root,
    acceptExitCodes: [0, 1, 128],
  });
  return result.exitCode === 0;
}

/**
 * How many commits sit strictly ABOVE `rev` on the current branch (`rev..HEAD`),
 * via `rev-list --count` — the mark-rebase-base notice's count. A read, not
 * enqueued.
 */
export async function countCommitsAbove(root: string, rev: string): Promise<number> {
  const raw = (
    await runGitText(["rev-list", "--count", ...revArgs(`${checkedRev(rev)}..HEAD`)], { cwd: root })
  ).trim();
  return Number(raw) || 0;
}

/** Where `git push` on this branch actually lands, and whether a lease can work. */
export interface PushTarget {
  remote: string;
  /** The branch name ON the remote — not necessarily the local name. */
  remoteBranch: string;
  /**
   * `refs/remotes/<remote>/<remoteBranch>` exists locally. `--force-with-lease`
   * compares against exactly that ref, so without it a lease can only ever fail
   * with "stale info" — which is what decides whether a rejected push may offer
   * a lease, a plain force, or neither.
   */
  trackingRefExists: boolean;
  /** Commits the push target has that we do not. */
  behind: number;
}

/**
 * Resolve where pushing this branch should land.
 *
 * The REMOTE follows git (`%(push:remotename)` accounts for
 * `branch.<n>.pushRemote` and `remote.pushDefault`, so a triangular setup
 * pushes to its push remote). The BRANCH NAME comes from the upstream, NOT from
 * git's `push.default` resolution: a branch tracking a differently-named remote
 * branch is refused outright under `simple`, and under `current` a bare push
 * silently creates a second remote branch named after the local one while the
 * tracked branch stops receiving anything. Following the upstream is
 * `push.default=upstream` semantics, and it is what the branch row's ahead/behind
 * is measured against — so the number the user sees is the number they act on.
 *
 * Matched on the FULL refname: `%(refname:short)` disambiguates to "heads/main"
 * when a tag shares the branch's name, which no caller's short name would match.
 */
export async function readPushTarget(root: string, branch: string): Promise<PushTarget | null> {
  const format = [
    "%(refname)",
    "%(push:remotename)",
    "%(upstream:remotename)",
    "%(upstream:remoteref)",
  ].join("%00");
  const raw = await runGitText(["for-each-ref", "refs/heads", `--format=${format}`], { cwd: root });

  const row = parseDelimited(raw, "\n", FIELD_SEP).find(
    (fields) => fields[0] === `refs/heads/${branch}`,
  );
  if (!row) {
    return null;
  }
  const [, pushRemote, upstreamRemote, upstreamRef] = row;
  const remote = pushRemote || upstreamRemote;
  const remoteBranch = (upstreamRef ?? "").slice("refs/heads/".length);
  if (!remote || !remoteBranch) {
    return null;
  }

  const trackingRef = `refs/remotes/${remote}/${remoteBranch}`;
  const exists = await runGit(["show-ref", "--verify", "--quiet", trackingRef], {
    cwd: root,
    acceptExitCodes: [0, 1],
  });
  if (exists.exitCode !== 0) {
    // No ref, so nothing to count against and nothing for a lease to read.
    return { remote, remoteBranch, trackingRefExists: false, behind: 0 };
  }
  // Counted against the ref we will actually push to, rather than read off
  // `%(upstream:track)`, which measures the upstream even when a push remote
  // sends the commits somewhere else.
  const behind = await runGitText(
    ["rev-list", "--count", ...revArgs(`HEAD..${checkedRev(trackingRef)}`)],
    { cwd: root },
  );
  return {
    remote,
    remoteBranch,
    trackingRefExists: true,
    behind: Number(behind.trim()) || 0,
  };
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
