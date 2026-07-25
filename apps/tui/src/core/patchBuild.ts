import { renameArgs } from "./diffs";
import { DIFF_PREFIX_ARGS, runGit, runGitText } from "./gitRunner";
import { buildSelectionPatch, parsePatch } from "./patch";
import type { HunkSelection, ParsedPatch, PatchTransform } from "./patch";
import { planFromEntries, planRebaseRange, runInteractivePlan, type PlanStep } from "./rebase";
import { readRepoActivity } from "./repo";

/**
 * Custom patch building (lazygit's ctrl+p): select lines from an OLD commit's
 * diff, then operate on them — apply, remove from the commit, move to the
 * index / a new commit / another commit. Ported from lazygit's
 * pkg/commands/git_commands/patch.go @080da5c, with one structural
 * divergence: lazygit installs `onSuccessfulContinue` callbacks that survive
 * conflict pauses; each verb here is ONE synchronous choreography instead —
 * the happy path completes atomically, and a conflicting replay pauses
 * honestly mid-rebase (the repo reads "rebasing", C/x work) with the builder
 * patch kept so the user can finish by hand. No cross-operation callbacks.
 *
 * The SELECTION math is the staging engine's (patch.ts), rendered PER
 * DIRECTION (renderBuilderPatch) — every marker/directionality invariant
 * carries.
 *
 * All verbs REQUIRE a clean worktree (the UI refuses first, git would refuse
 * anyway mid-rebase): lazygit threads an explicit stash through move-to-index
 * instead; requiring cleanliness gets the same safety without a stash dance.
 */

/** git's well-known empty-tree object: the diff base for a ROOT commit. */
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/**
 * The commit's diff base. Merge commits are refused — the same rule as every
 * history edit (a merge has no single parent diff to select lines from).
 */
export async function patchBaseOf(
  root: string,
  sha: string,
): Promise<{ base: string } | { error: string }> {
  const tokens = (await runGitText(["rev-list", "--parents", "-n1", sha], { cwd: root }))
    .trim()
    .split(/\s+/);
  if (tokens.length > 2) {
    return { error: "cannot build a patch from a merge commit" };
  }
  return { base: tokens[1] ?? EMPTY_TREE };
}

export interface CommitFileEntry {
  path: string;
  /** Pre-rename path (status R); the diff needs both. */
  origPath?: string;
  /** One-letter name-status (A/M/D/R/C/T). */
  status: string;
}

/** The commit's touched files, rename-aware — the builder's picker list. */
export async function listCommitFiles(root: string, sha: string): Promise<CommitFileEntry[]> {
  const base = await patchBaseOf(root, sha);
  if ("error" in base) {
    return [];
  }
  const raw = await runGitText(
    ["diff", "--no-ext-diff", "--name-status", ...renameArgs(), "-z", base.base, sha],
    { cwd: root },
  );
  const tokens = raw.split("\0").filter((token) => token !== "");
  const entries: CommitFileEntry[] = [];
  for (let index = 0; index < tokens.length;) {
    const status = tokens[index]?.[0] ?? "";
    if (status === "R" || status === "C") {
      // -z emits: STATUS<nul>OLD<nul>NEW
      entries.push({ status, origPath: tokens[index + 1], path: tokens[index + 2] ?? "" });
      index += 3;
    } else {
      entries.push({ status, path: tokens[index + 1] ?? "" });
      index += 2;
    }
  }
  return entries.filter((entry) => entry.path !== "");
}

/**
 * One file's `parent..commit` patch at DEFAULT context — the engine's hunk
 * math is golden-tested against default context, and builder selections are
 * built from these hunks (same rule as the staging editor's loader).
 */
export async function loadCommitFilePatch(
  root: string,
  sha: string,
  path: string,
  origPath?: string,
): Promise<{ patch: ParsedPatch; rawText: string } | { error: string }> {
  const base = await patchBaseOf(root, sha);
  if ("error" in base) {
    return base;
  }
  const paths = origPath ? [origPath, path] : [path];
  const text = await runGitText(
    [
      ...DIFF_PREFIX_ARGS,
      "diff",
      "--no-ext-diff",
      "--no-color",
      ...renameArgs(),
      base.base,
      sha,
      "--",
      ...paths,
    ],
    { cwd: root },
  );
  const patch = parsePatch(text);
  if (!patch) {
    return { error: `no textual diff for ${path} in ${sha.slice(0, 7)}` };
  }
  return { patch, rawText: text };
}

/** One builder file: its patch (parsed + verbatim) and what is selected. */
export interface BuilderFile {
  patch: ParsedPatch;
  /** The file's ORIGINAL patch text, byte-exact. */
  rawText: string;
  /** Line-level selections require patch.isEditable; "whole" never does. */
  selection: "whole" | HunkSelection[];
}

/**
 * The aggregate custom patch, rendered PER DIRECTION (lazygit's
 * PatchToApply(reverse) does the same — one selection, two patch texts):
 *
 * - "keep-old"  = FORWARD shape. Matches parent-side content; unselected
 *   deletions stay as context. For `apply` and the verbs that apply forward
 *   at an ancestor (new-commit-before, move to an older commit).
 * - "keep-new"  = REVERSE shape (`apply --reverse` matches its NEW side).
 *   Unselected additions stay as context, unselected deletions drop —
 *   exactly the commit's own content, which is what the worktree holds while
 *   a verb is stopped AT the commit. Using keep-old there fails outright the
 *   moment a selection leaves a deletion unselected (review-caught HIGH,
 *   verified against real git).
 *
 * A WHOLE file contributes its original patch text verbatim — direction-
 * agnostic, and the only way to include the non-editable shapes
 * (new/deleted/rename/binary); added files are therefore whole-file-only
 * (lazygit line-selects them via its diff-against-empty rewrite; recorded
 * divergence). Partial sub-patches KEEP the index line: these diffs come
 * from immutable commits, so the blob ids are always valid and --3way can
 * actually rescue divergent content.
 */
export function renderBuilderPatch(
  files: BuilderFile[],
  transform: PatchTransform,
): { patch: string } | { error: string } {
  const parts: string[] = [];
  for (const file of files) {
    if (file.selection === "whole") {
      parts.push(file.rawText);
      continue;
    }
    if (file.selection.length === 0) {
      continue;
    }
    const text = buildSelectionPatch(file.patch, file.selection, transform, {
      keepIndexLine: true,
    });
    if (text === null) {
      // The engine's no-newline-marker refusal (or a non-editable patch the
      // UI should never have line-selected): name the file for the notice.
      return {
        error: `cannot subset ${file.patch.path} here (no-newline marker) — select the whole hunk`,
      };
    }
    parts.push(text);
  }
  if (parts.length === 0) {
    return { error: "the custom patch is empty" };
  }
  return { patch: parts.join("") };
}

// ── choreography primitives ───────────────────────────────────────────────────

/** lazygit's custom-patch apply: 3-way, index+worktree together. */
function applyPatchText(root: string, patchText: string, options: { reverse?: boolean } = {}) {
  const args = ["apply", "--3way", "--index", "--whitespace=nowarn"];
  if (options.reverse) {
    args.push("--reverse");
  }
  args.push("-");
  return runGit(args, { cwd: root, input: patchText });
}

/** lazygit's AmendHead, plus --no-verify: this amend is CHOREOGRAPHY
 *  plumbing, and a formatting hook mid-rebase would fold content the user
 *  never selected into the rewritten commit (the amend-into precedent). */
function amendHead(root: string) {
  return runGit(
    ["commit", "--amend", "--no-edit", "--allow-empty", "--allow-empty-message", "--no-verify"],
    { cwd: root },
  );
}

/** `rebase --continue`, GIT_EDITOR pinned (continueOperation's rule). Exit 0
 *  means EITHER done or parked at the next edit stop — callers check. */
function continueRebase(root: string) {
  return runGit(["rebase", "--continue"], { cwd: root, env: { GIT_EDITOR: "true" } });
}

/** Marker-file check (readRepoActivity's rule — never stderr prose), resolved
 *  through the worktree-safe absolute git dir. */
export async function isRebaseInProgress(root: string): Promise<boolean> {
  return isRebasing(root);
}

async function isRebasing(root: string): Promise<boolean> {
  const gitDir = (await runGitText(["rev-parse", "--absolute-git-dir"], { cwd: root })).trim();
  return readRepoActivity(gitDir) === "rebasing";
}

/**
 * Start an interactive rebase parked at `stops` (edit steps), picking
 * everything else from the oldest stop to HEAD. Reuses the rebase-plan
 * machinery end to end: sha-addressed todo, --empty=keep, the
 * in-progress-rebase guard.
 */
async function stopAt(root: string, stops: string[], oldest: string): Promise<void> {
  const plan = await planRebaseRange(root, oldest);
  if ("error" in plan) {
    throw new Error(plan.error);
  }
  const stopSet = new Set(stops);
  const steps: PlanStep[] = plan.commits.map((commit) => ({
    action: stopSet.has(commit.sha) ? "edit" : "pick",
    sha: commit.sha,
  }));
  await runInteractivePlan(root, planFromEntries(plan.baseArgs, steps));
  if (!(await isRebasing(root))) {
    // Reaching the first stop is the contract; anything else means git did
    // something we did not plan for — bail before touching content.
    throw new Error("rebase did not stop at the target commit");
  }
}

/**
 * The bridge patch: after reverse-applying the selection and amending, the
 * diff `HEAD..<original sha>` is exactly the removed content — re-derived so
 * that re-applying it elsewhere cannot conflict WITH ITSELF when the
 * selection took only some of a run of adjacent added lines (lazygit's
 * diffHeadAgainstCommit, comment preserved because the failure is subtle).
 */
function bridgePatch(root: string, originalSha: string) {
  return runGitText(
    [...DIFF_PREFIX_ARGS, "diff", "--no-ext-diff", "--no-color", `HEAD..${originalSha}`],
    { cwd: root },
  );
}

// ── the verbs ─────────────────────────────────────────────────────────────────
// Each is the raw choreography; mutations.ts wraps them in enqueue (the same
// split as runInteractivePlan/executeInteractivePlan). A conflicting
// `rebase --continue` THROWS with the repo left "rebasing" — the caller's
// conflict interceptor turns that into the standard paused-operation flow.

/** Apply the custom patch to the worktree+index (a / r in the menu). */
export function runApplyCustomPatch(root: string, patchText: string, reverse: boolean) {
  return applyPatchText(root, patchText, { reverse });
}

/** Remove the selected lines from the commit (lazygit's d). */
export async function runRemoveFromCommit(root: string, sha: string, patchText: string) {
  await stopAt(root, [sha], sha);
  try {
    await applyPatchText(root, patchText, { reverse: true });
    await amendHead(root);
  } catch (error) {
    // Nothing replayed yet — the stop is still pristine, so abort cleanly
    // rather than leaving a rebase parked on a half-applied index.
    await runGit(["rebase", "--abort"], { cwd: root });
    throw error;
  }
  await continueRebase(root);
}

/** Remove from the commit AND land the lines in the index (lazygit's i). */
export async function runMoveToIndex(root: string, sha: string, patchText: string) {
  await stopAt(root, [sha], sha);
  let bridge: string;
  try {
    await applyPatchText(root, patchText, { reverse: true });
    await amendHead(root);
    bridge = await bridgePatch(root, sha);
  } catch (error) {
    await runGit(["rebase", "--abort"], { cwd: root });
    throw error;
  }
  await continueRebase(root);
  // Only on a CLEAN finish: a conflicting replay threw above, leaving the
  // pause (and the builder patch) to the user.
  await runGit(["apply", "--3way", "--index", "--whitespace=nowarn", "-"], {
    cwd: root,
    input: bridge,
  });
}

/** Split the lines into a NEW commit directly after the source (lazygit's n). */
export async function runMoveToNewCommit(
  root: string,
  sha: string,
  patchText: string,
  message: string,
) {
  await stopAt(root, [sha], sha);
  try {
    await applyPatchText(root, patchText, { reverse: true });
    await amendHead(root);
    const bridge = await bridgePatch(root, sha);
    await runGit(["apply", "--3way", "--index", "--whitespace=nowarn", "-"], {
      cwd: root,
      input: bridge,
    });
    await runGit(["commit", "--cleanup=strip", "--no-verify", "-F", "-"], {
      cwd: root,
      input: message,
    });
  } catch (error) {
    await runGit(["rebase", "--abort"], { cwd: root });
    throw error;
  }
  await continueRebase(root);
}

/** A NEW commit directly BEFORE the source (lazygit's N): stop below the
 *  source, commit the patch there, and let the source's replay dedupe — its
 *  3-way replay sees the lines already present. */
export async function runMoveToNewCommitBefore(
  root: string,
  sha: string,
  patchText: string,
  message: string,
) {
  // lazygit stops at the commit BELOW the source (its commits[idx+1]) — for
  // us that is the source's parent: park there, commit the patch on top,
  // and the source's own replay 3-way-dedupes the lines it used to carry.
  const base = await patchBaseOf(root, sha);
  if ("error" in base) {
    throw new Error(base.error);
  }
  if (base.base === EMPTY_TREE) {
    throw new Error("cannot insert a commit before the root commit");
  }
  await stopAt(root, [base.base], base.base);
  try {
    await applyPatchText(root, patchText, { reverse: false });
    await runGit(["commit", "--cleanup=strip", "--no-verify", "-F", "-"], {
      cwd: root,
      input: message,
    });
  } catch (error) {
    await runGit(["rebase", "--abort"], { cwd: root });
    throw error;
  }
  await continueRebase(root);
}

/** Move the lines to ANOTHER commit (lazygit's m), either direction. Takes
 *  BOTH patch shapes: the older-destination leg applies FORWARD at the
 *  destination (keep-old), the newer-destination leg reverse-applies at the
 *  source (keep-new) — see renderBuilderPatch. */
export async function runMoveToCommit(
  root: string,
  sourceSha: string,
  destSha: string,
  patchText: { forward: string; reverse: string },
) {
  // Which is older decides the shape. merge-base --is-ancestor is the
  // locale-independent order test (the isBranchMerged precedent).
  const destOlder =
    (
      await runGit(["merge-base", "--is-ancestor", destSha, sourceSha], {
        cwd: root,
        acceptExitCodes: [0, 1],
      })
    ).exitCode === 0;

  if (destOlder) {
    // Destination is BELOW the source: park at the destination, apply the
    // patch forward there, amend; the source's own replay then 3-way-dedupes
    // the lines it used to carry (lazygit's single-stop branch).
    await stopAt(root, [destSha], destSha);
    try {
      await applyPatchText(root, patchText.forward, { reverse: false });
      await amendHead(root);
    } catch (error) {
      await runGit(["rebase", "--abort"], { cwd: root });
      throw error;
    }
    await continueRebase(root);
    return;
  }

  // Destination is ABOVE the source: two stops — remove at the source,
  // bridge, then land the bridge at the destination (lazygit's daemon path,
  // expressed as two edit steps in one todo). The symmetric ancestry check is
  // LOAD-BEARING: "not older" also covers an unrelated-branch destination,
  // which would let the source be rewritten and then strand the bridge when
  // the second stop never comes — refuse BEFORE touching anything.
  const destNewer =
    (
      await runGit(["merge-base", "--is-ancestor", sourceSha, destSha], {
        cwd: root,
        acceptExitCodes: [0, 1],
      })
    ).exitCode === 0;
  if (!destNewer) {
    throw new Error("destination commit is not on this branch");
  }
  await stopAt(root, [sourceSha, destSha], sourceSha);
  let bridge: string;
  try {
    await applyPatchText(root, patchText.reverse, { reverse: true });
    await amendHead(root);
    bridge = await bridgePatch(root, sourceSha);
  } catch (error) {
    await runGit(["rebase", "--abort"], { cwd: root });
    throw error;
  }
  await continueRebase(root);
  if (!(await isRebasing(root))) {
    throw new Error("rebase did not stop at the destination commit");
  }
  await applyPatchText(root, bridge, { reverse: false });
  await amendHead(root);
  await continueRebase(root);
}
