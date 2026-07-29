import { getFiletypeFromFileName } from "@pierre/diffs";
import { createHunkDiffFilesFromPatch, type HunkDiffFile } from "../hunkdiff/opentui";
import { readWorktreeFile } from "./blob";
import { conflictLensPatch } from "./conflicts";
import { DIFF_PREFIX_ARGS, isGitAbortError, runGit, runGitText } from "./gitRunner";
import { shellQuote } from "./shell";
import { parseNumstat } from "./status";
import type { StatusEntry } from "./types";

/**
 * The DEFAULT per-view display budget (`newDiffViewBudget()`). Row windowing
 * mounts only visible rows, so a whole giant diff renders and scrolls fine —
 * but the JS-side row/geometry objects plus the backing patch strings are
 * whole-file, and on bun/JSC that high-water heap never returns to the OS, so
 * this bound sets the steady-state RSS plateau. 10-20k covers any real reading
 * session; a view past it truncates with a banner that names the full-diff
 * escape hatch (a keypress rebuilds THAT view with FULL_DIFF_VIEW_LINES).
 */
export const MAX_DIFF_VIEW_LINES = 15_000;

/**
 * The CIRCUIT BREAKER ceiling — the true memory limit, not a working budget.
 * Two roles: (1) the full-diff escape hatch rebuilds a truncated view with
 * this budget (a pathological patch — hundreds of thousands of rows, megabytes
 * of minified text per row — is still capped here so it can't exhaust memory);
 * (2) the staging/resolve/patch-builder editors, which cannot use a truncated
 * view (their rows must align with the full parsed patch) and have no escape
 * hatch, refuse a file only past this bound. Before windowing it sat at 4,000.
 */
export const FULL_DIFF_VIEW_LINES = 100_000;

/**
 * One VIEW's shared row budget. A single main-pane view can aggregate many
 * patchToDiffFiles calls (whole-tree overview: unstaged + staged + up to 50
 * untracked + conflicts), so the cap must be drawn from one pot — capping
 * per call would let a pile of medium files re-create the fatal row count.
 * Callers create one per view and pass it to every loader composing it.
 */
export interface DiffViewBudget {
  limit: number;
  remaining: number;
  /** Body rows seen across the whole view, INCLUDING dropped ones. */
  total: number;
  /** Files dropped entirely after the budget ran out. */
  hiddenFiles: number;
}

export function newDiffViewBudget(limit = MAX_DIFF_VIEW_LINES): DiffViewBudget {
  return { limit, remaining: limit, total: 0, hiddenFiles: 0 };
}

export interface DiffViewTruncation {
  shown: number;
  total: number;
  hiddenFiles: number;
}

/** What a view's banner should say, or null when everything fit. */
export function viewTruncation(budget: DiffViewBudget): DiffViewTruncation | null {
  const shown = budget.limit - budget.remaining;
  return budget.total > shown
    ? { shown, total: budget.total, hiddenFiles: budget.hiddenFiles }
    : null;
}

// Standard unified hunk. Combined (merge) diffs use `@@@ … @@@` with one
// -range PER PARENT; those never get a mid-hunk cut (rewriting multi-parent
// counts isn't worth it) — they truncate at whole-hunk boundaries instead.
const STANDARD_HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/;

/** True for unified-diff hunk BODY rows (context/add/del/no-newline marker).
 *  Combined-diff bodies use two prefix COLUMNS ("++", " +", "- "…) whose
 *  first character is still one of these, so the test covers both forms. */
function isHunkBodyLine(line: string) {
  const first = line[0];
  return first === " " || first === "+" || first === "-" || first === "\\";
}

/** Estimated rendered rows for one line: long lines WRAP into several rows,
 *  so a 4000-line minified diff can cost far more than 4000 mounted rows.
 *  Conservative 200-column estimate — overestimating only truncates earlier. */
function rowCost(line: string) {
  return 1 + Math.floor(line.length / 200);
}

/**
 * Wrap-aware estimate of the rows a patch mounts (hunk headers included).
 * This is the unit MAX_DIFF_VIEW_LINES budgets — the staging guard and the
 * display truncation must count with the SAME ruler. Metadata lines that
 * share prefixes (`+++`, `---`) always precede the first `@@` of their file
 * block, so the in-hunk flag cannot misfire on them; combined `@@@` headers
 * match `startsWith("@@")` and are counted like any other hunk.
 */
export function patchRenderCost(patchText: string) {
  let cost = 0;
  let inHunk = false;
  for (const line of patchText.split("\n")) {
    if (line.startsWith("@@")) {
      inHunk = true;
      cost += 1;
      continue;
    }
    if (!inHunk) {
      continue;
    }
    if (isHunkBodyLine(line)) {
      cost += rowCost(line);
    } else {
      inHunk = false;
    }
  }
  return cost;
}

function countFileHeaders(patchText: string) {
  let count = 0;
  for (const line of patchText.split("\n")) {
    if (line.startsWith("diff --git ")) {
      count += 1;
    }
  }
  return count;
}

interface TruncateResult {
  text: string;
  /** Row cost actually emitted. */
  kept: number;
  /** Row cost of the whole patch, dropped parts included. */
  total: number;
  hiddenFiles: number;
  truncated: boolean;
}

/**
 * Cut a patch to at most `maxCost` rendered rows for DISPLAY. A standard
 * hunk can be cut mid-body (its `@@` counts get rewritten so the result
 * still parses); combined `@@@` hunks are kept or dropped whole. Everything
 * after the cut is dropped, with whole files counted for the banner. The
 * output is never fed to `git apply` — the staging editor refuses oversized
 * files outright instead of editing a truncated view.
 */
function truncatePatchForDisplay(patchText: string, maxCost: number): TruncateResult {
  const lines = patchText.split("\n");
  const out: string[] = [];
  let budget = maxCost;
  let total = 0;
  let hiddenFiles = 0;
  let truncated = false;
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    if (line.startsWith("@@")) {
      let end = index + 1;
      while (end < lines.length && isHunkBodyLine(lines[end]!)) {
        end += 1;
      }
      const body = lines.slice(index + 1, end);
      let bodyCost = 0;
      for (const bodyLine of body) {
        bodyCost += rowCost(bodyLine);
      }
      total += 1 + bodyCost;
      if (!truncated) {
        if (1 + bodyCost <= budget) {
          out.push(line, ...body);
          budget -= 1 + bodyCost;
        } else {
          truncated = true;
          const standard = line.match(STANDARD_HUNK);
          if (standard && budget > 1) {
            let costLeft = budget - 1; // the rewritten header renders a row
            const keptRows: string[] = [];
            let deletions = 0;
            let additions = 0;
            let context = 0;
            for (const bodyLine of body) {
              const cost = rowCost(bodyLine);
              if (cost > costLeft) {
                break;
              }
              keptRows.push(bodyLine);
              costLeft -= cost;
              if (bodyLine.startsWith("+")) {
                additions += 1;
              } else if (bodyLine.startsWith("-")) {
                deletions += 1;
              } else if (bodyLine.startsWith(" ")) {
                context += 1;
              }
            }
            if (keptRows.length > 0) {
              out.push(
                `@@ -${standard[1]},${deletions + context} +${standard[2]},${additions + context} @@${standard[3] ?? ""}`,
                ...keptRows,
              );
              budget = costLeft;
            }
          }
        }
      }
      index = end;
      continue;
    }
    if (truncated) {
      if (line.startsWith("diff --git ")) {
        hiddenFiles += 1;
      }
      index += 1;
      continue;
    }
    out.push(line);
    index += 1;
  }
  if (!truncated) {
    return { text: patchText, kept: maxCost - budget, total, hiddenFiles: 0, truncated: false };
  }
  // The cut can land exactly on a file boundary, leaving that file's metadata
  // emitted with zero hunks — drop the phantom block and count it hidden.
  const lastHeader = out.findLastIndex((outLine) => outLine.startsWith("diff --git "));
  if (lastHeader >= 0 && !out.slice(lastHeader).some((outLine) => outLine.startsWith("@@"))) {
    out.length = lastHeader;
    hiddenFiles += 1;
  }
  return {
    text: `${out.join("\n")}\n`,
    kept: maxCost - budget,
    total,
    hiddenFiles,
    truncated: true,
  };
}

/**
 * Parse raw patch text into hunkdiff's public file model, with language
 * detection. Display callers pass their VIEW's shared budget (one per
 * buildMainContent view — a per-call cap would let a pile of medium files
 * re-create the fatal row count); the staging editor passes `null`: it must
 * never see a silently truncated file (its rows have to align with the full
 * parsed patch) and applies its own patchRenderCost guard instead.
 */
export function patchToDiffFiles(
  patchText: string,
  sourceId: string,
  budget: DiffViewBudget | null,
): HunkDiffFile[] {
  if (!patchText.trim()) {
    return [];
  }

  let text = patchText;
  if (budget) {
    if (budget.remaining <= 0) {
      budget.total += patchRenderCost(patchText);
      budget.hiddenFiles += countFileHeaders(patchText);
      return [];
    }
    const result = truncatePatchForDisplay(patchText, budget.remaining);
    budget.total += result.total;
    budget.remaining -= result.kept;
    budget.hiddenFiles += result.hiddenFiles;
    text = result.text;
  }

  // createHunkDiffFilesFromPatch does not infer languages, and hunkdiff only syntax
  // highlights files whose `language` is set, so fill it from the path here.
  return createHunkDiffFilesFromPatch(text, sourceId).map((file) => ({
    ...file,
    language: file.language ?? languageForPath(file.path ?? file.metadata.name),
  }));
}

/**
 * Present FILE CONTENT through the diff renderer: synthesize an all-context
 * patch (one hunk, every line a context line) so highlighting, wrap, line
 * numbers, and row windowing come from the existing pipeline with no new
 * machinery. Content lines are prefixed with " ", so a line that happens to
 * read "\ No newline at end of file" can never be mistaken for the marker.
 */
export function fileContentToDiffFiles(
  filePath: string,
  text: string,
  budget: DiffViewBudget,
): HunkDiffFile[] {
  // ESC/BEL become visible symbols BEFORE synthesis: the parser's
  // normalizePatchText strips terminal-control sequences, and a cross-line
  // OSC/DCS would delete the NEWLINES inside it — the declared @@ count then
  // disagrees with the body and the parser throws. (Raw ESC reaching the
  // terminal would corrupt the display anyway; ␛[31m is the honest render.)
  const safe = text.replaceAll("\x1b", "␛").replaceAll("\x07", "␇");
  const lines = safe.split("\n");
  if (lines[lines.length - 1] === "") {
    lines.pop(); // trailing newline: not a line of its own
  }
  const body = lines.map((line) => ` ${line}`).join("\n");
  const patch =
    `diff --git a/${filePath} b/${filePath}\n` +
    `--- a/${filePath}\n` +
    `+++ b/${filePath}\n` +
    `@@ -1,${lines.length} +1,${lines.length} @@\n` +
    `${body}\n`;
  return patchToDiffFiles(patch, `file:${filePath}`, budget);
}

/** Shiki language id for a path (shared by hunkdiff files and the staging editor). */
export function languageForPath(path: string | undefined) {
  if (!path) {
    return undefined;
  }
  return getFiletypeFromFileName(path) ?? undefined;
}

/**
 * Session-only rename-detection similarity threshold (lazygit's )/( and
 * gui.renameSimilarityThreshold; the settings row is the persistent path).
 * Module state like ignoreWhitespace, read at spawn time. null = git's own
 * default (`--find-renames` with no percent, i.e. 50%).
 */
let renameThreshold: number | null = null;

export function setRenameThreshold(threshold: number | null) {
  renameThreshold = threshold;
}

export function renameThresholdValue(): number | null {
  return renameThreshold;
}

/** `--find-renames[=n%]` at the session threshold — the ONE rename-arg source
 *  (the commit patch-builder in patchBuild.ts reuses it so its picker never
 *  forks from the threshold-aware commit view). */
export const renameArgs = () =>
  renameThreshold === null ? ["--find-renames"] : [`--find-renames=${renameThreshold}%`];

/** git's empty tree: the left side of a ROOT commit's diff, where `<sha>^`
 *  does not resolve. Constant since git's inception (it is sha1 of an empty
 *  tree object) and git resolves it in any repo without it being written. */
export const EMPTY_TREE_HASH = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** Whether `rev` has a parent — false for a root commit, where callers must
 *  diff against EMPTY_TREE_HASH instead of `<rev>^`. */
export async function hasParent(root: string, rev: string): Promise<boolean> {
  const result = await runGit(["rev-parse", "--verify", "--quiet", `${rev}^`], {
    cwd: root,
    acceptExitCodes: [0, 1], // 1 = no such revision
  });
  return result.exitCode === 0;
}

/** What `git difftool` should open, in git's own terms. */
export interface DifftoolTarget {
  /** Repo-relative path, or "." for the whole tree. */
  path: string;
  /** --dir-diff: the path is a directory, or the target is a whole commit. */
  directory?: boolean;
  /** --cached: compare the INDEX rather than the worktree. Never with refs. */
  staged?: boolean;
  /** Left side. Empty = the working copy (or, with `to`, git's default). */
  from?: string;
  /** Right side. Empty = the working copy. */
  to?: string;
  /** -R: swap the sides (diffing mode's reversed direction). */
  reverse?: boolean;
}

/**
 * The external-difftool command line, a port of lazygit's OpenDiffToolCmdObj
 * (diff.go:88). `--no-prompt` is load-bearing: without it git asks "Launch
 * 'tool' [Y/n]?" per file, on a terminal we have suspended and handed away.
 *
 * Returns null for a ref that git would read as an OPTION — see below. The
 * caller must treat null as "refuse", never as "run it unquoted".
 *
 * TWO layers of defence, because this string reaches `/bin/sh` AND `git`:
 *
 * 1. shellQuote on every VALUE stops the shell reading a path or ref as
 *    syntax. Flags are ours and go through literally.
 * 2. Refs are the dangerous half and quoting does NOT help them: git parses a
 *    leading-dash argument as an option no matter how the shell delivered it,
 *    and `git difftool` is exactly the command whose options run programs
 *    (--extcmd/-x/-t). `--` only guards the PATH, which trails it. So refs go
 *    behind `--end-of-options` (hence -R moving ahead of it) — emitted ONLY
 *    when a ref is present, so a path-only press still works on git < 2.24,
 *    where the flag does not exist. A ref that starts with "-" is REFUSED
 *    outright, which is the layer that covers old git.
 *
 * Not hypothetical: `git update-ref` creates refs/heads/--extcmd=… that
 * `git branch` would refuse, a tag of that shape survives `git clone`, and
 * cloning a hostile repo is an ordinary thing to do. Probed end to end.
 */
export function difftoolCommand(target: DifftoolTarget): string | null {
  if (target.from?.startsWith("-") || target.to?.startsWith("-")) {
    return null;
  }
  const args = ["difftool", "--no-prompt"];
  if (target.directory) {
    args.push("--dir-diff");
  }
  if (target.staged) {
    args.push("--cached");
  }
  // Before --end-of-options: after it, git would read -R as a revision.
  if (target.reverse) {
    args.push("-R");
  }
  // Only when a ref is actually present: refs are the injection vector, and
  // an unconditional flag would break every press on git < 2.24, where
  // --end-of-options does not exist.
  if (target.from || target.to) {
    args.push("--end-of-options");
  }
  if (target.from) {
    args.push(shellQuote(target.from));
  }
  if (target.to) {
    args.push(shellQuote(target.to));
  }
  args.push("--", shellQuote(target.path));
  return `git ${args.join(" ")}`;
}

/**
 * Whether git has an external difftool to open. PROBED, and the reason this
 * check exists: with NO tool key set, `git difftool --no-prompt` prints a wall
 * of explanation and then walks a hardcoded candidate list
 * (opendiff/kompare/emerge/vimdiff/…), launching whichever it finds — on a
 * terminal we have just suspended and handed over. A notice naming the config
 * key beats dropping someone into vimdiff they did not ask for.
 *
 * Every key git can resolve counts, not just the two obvious ones: with
 * `difftool.guiDefault=true` a plain `git difftool` resolves diff.guitool →
 * merge.guitool, so a user configured that way is properly set up and must not
 * be refused (review-caught; both halves probed against real git).
 */
export async function hasDiffTool(root: string): Promise<boolean> {
  const raw = await runGitText(
    ["config", "-z", "--get-regexp", String.raw`^(diff|merge)\.(gui)?tool$`],
    { cwd: root, acceptExitCodes: [0, 1] }, // 1 = no key matched
  );
  return raw.split("\0").some((record) => record.includes("\n"));
}

/**
 * The flags every patch-producing diff shares, rename detection included. A
 * function, not a const, because renameThreshold is read at spawn time. It
 * feeds BOTH view diffs and staging-engine loads, and the threshold MUST apply
 * to both: the view and the engine have to agree on whether a file is a rename
 * (rename patches stage whole-file only), so the arg lists must not fork. Arg
 * ORDER is unchanged from the old const so the parsers see identical shapes.
 */
const diffBaseArgs = () => ["diff", "--no-ext-diff", "--no-color", ...renameArgs()];

/**
 * Session-only whitespace suppression (lazygit's ctrl+w; never persisted).
 * Module state like the key table: one flag, flipped by the shell, read at
 * spawn time. It rides contextArgs because "a context was passed" is exactly
 * "this is a view diff" — engine loads pass no context and MUST stay
 * whitespace-exact (a -w patch does not apply).
 */
let ignoreWhitespace = false;

export function setIgnoreWhitespace(on: boolean) {
  ignoreWhitespace = on;
}

export function diffIgnoresWhitespace(): boolean {
  return ignoreWhitespace;
}

/**
 * `-U<n>` for view diffs; omitted = git's default. The staging editor MUST
 * load without it: the patch engine's hunk math is golden-tested against the
 * default context, and selections are built from those hunks.
 */
const contextArgs = (context?: number) =>
  context === undefined ? [] : [`-U${context}`, ...(ignoreWhitespace ? ["-w"] : [])];

/**
 * READ options for view loaders: identical concurrent reads share one process,
 * and the main-content effect's AbortSignal kills a superseded build's spawns.
 * dedupe is always safe here (pure reads); `signal` is threaded from the shell.
 */
export function viewReadOpts(root: string, signal?: AbortSignal) {
  return { cwd: root, dedupe: true, signal } as const;
}

/** Raw unstaged patch text for one file (feeds both rendering and the patch engine). */
export function loadRawUnstagedPatch(
  root: string,
  path: string,
  context?: number,
  signal?: AbortSignal,
) {
  return runGitText(
    [...DIFF_PREFIX_ARGS, ...diffBaseArgs(), ...contextArgs(context), "--", path],
    viewReadOpts(root, signal),
  );
}

/** Raw staged patch text for one file. */
export function loadRawStagedPatch(
  root: string,
  path: string,
  origPath?: string,
  context?: number,
  signal?: AbortSignal,
) {
  const paths = origPath ? [path, origPath] : [path];
  return runGitText(
    [...DIFF_PREFIX_ARGS, ...diffBaseArgs(), ...contextArgs(context), "--staged", "--", ...paths],
    viewReadOpts(root, signal),
  );
}

/** Load the unstaged patch for one tracked file. */
export async function loadUnstagedFileDiff(
  root: string,
  entry: StatusEntry,
  budget: DiffViewBudget,
  context?: number,
  signal?: AbortSignal,
) {
  const patch = await loadRawUnstagedPatch(root, entry.path, context, signal);
  return patchToDiffFiles(patch, `unstaged:${entry.path}`, budget);
}

/** Context large enough that every hunk spans the whole file. */
export const FULL_FILE_CONTEXT = 999_999;

/**
 * Diffing mode's two-endpoint diff (lazygit's W): exactly `git diff <from>
 * <to>` — NOT the rev lens's three-dot merge-base range. The mode's contract
 * is "compare these two trees as they are", direction included. Reverse
 * SWAPS THE ARGS, deliberately not lazygit's -R: with -R git also swaps the
 * a/ b/ prefix ORDER in the headers ("diff --git b/x a/x"), which breaks the
 * DIFF_PREFIX_ARGS parsing invariant — lazygit renders raw text, we parse.
 */
export async function loadDiffBetween(
  root: string,
  from: string,
  to: string,
  reverse: boolean,
  budget: DiffViewBudget,
  context?: number,
  signal?: AbortSignal,
): Promise<HunkDiffFile[]> {
  const range = reverse ? [to, from] : [from, to];
  const patch = await runGitText(
    [...DIFF_PREFIX_ARGS, ...diffBaseArgs(), ...contextArgs(context), ...range, "--"],
    viewReadOpts(root, signal),
  );
  return patchToDiffFiles(patch, `diffing:${range.join(":")}`, budget);
}

/**
 * What one revision lens should DECORATE: per-file +/- stats. A commit lens
 * (base undefined) shows what the commit itself touched — diff-tree with
 * --root handles the initial commit; merge commits emit nothing without -c,
 * so a merge lens renders an undecorated tree (accepted). A branch lens
 * (base "HEAD") shows what the branch CARRIES over the merge base — the
 * three-dot range, NOT a two-endpoint diff: against a branch that is merely
 * BEHIND, a two-endpoint diff would paint every file HEAD advanced as
 * deletions the branch never made. No merge base (unrelated histories) =
 * an undecorated tree.
 */
export async function loadRevStats(
  root: string,
  rev: string,
  base?: string,
): Promise<Map<string, { additions: number; deletions: number }>> {
  const stats = new Map<string, { additions: number; deletions: number }>();
  try {
    const raw = base
      ? await runGitText(["diff", "--numstat", "--no-renames", "-z", `${base}...${rev}`], {
          cwd: root,
        })
      : await runGitText(["diff-tree", "-r", "--root", "--numstat", "--no-renames", "-z", rev], {
          cwd: root,
        });
    // diff-tree prefixes its output with the rev id token; parseNumstat
    // skips tokens without the adds/dels shape, so it is harmless.
    parseNumstat(raw, stats);
  } catch {
    // Bad rev: an undecorated tree, same convention as the blob reads.
  }
  return stats;
}

/**
 * One file's (or directory's, via a trailing-slash pathspec) slice of a
 * revision lens diff: what the COMMIT changed there (base undefined,
 * diff-tree --root), or how the BRANCH differs from the checkout there.
 * Empty when the rev didn't touch the path.
 */
export async function loadRevSliceDiff(
  root: string,
  rev: string,
  base: string | undefined,
  pathspec: string,
  budget: DiffViewBudget,
  context?: number,
  signal?: AbortSignal,
): Promise<HunkDiffFile[]> {
  try {
    // Branch slices: merge-base semantics (see loadRevStats) and NO rename
    // detection — the decorations are rename-free, and a dir slice finding
    // an intra-dir rename would disagree with the tree's own numbers.
    const patch = base
      ? await runGitText(
          [
            ...DIFF_PREFIX_ARGS,
            "diff",
            "--no-ext-diff",
            "--no-color",
            "--no-renames",
            ...contextArgs(context),
            `${base}...${rev}`,
            "--",
            pathspec,
          ],
          viewReadOpts(root, signal),
        )
      : await runGitText(
          [
            ...DIFF_PREFIX_ARGS,
            "diff-tree",
            "-r",
            "-p",
            "--root",
            "--no-commit-id",
            "--no-ext-diff",
            "--no-color",
            ...contextArgs(context),
            rev,
            "--",
            pathspec,
          ],
          viewReadOpts(root, signal),
        );
    return patchToDiffFiles(patch, `revslice:${rev}:${pathspec}`, budget);
  } catch (error) {
    // An abort must stay an abort; only real failures fall back to "empty".
    if (isGitAbortError(error)) {
      throw error;
    }
    return [];
  }
}

/**
 * One file's HEAD→worktree diff (staged + unstaged merged) with the WHOLE
 * file as context — the `v` file view: full content, changes rendered in
 * place. Returns [] when HEAD is unborn or the diff is empty (mode-only
 * change); the caller falls back to plain content.
 */
export async function loadFullContextFileDiff(
  root: string,
  entry: StatusEntry,
  budget: DiffViewBudget,
  signal?: AbortSignal,
) {
  let patch: string;
  try {
    patch = await runGitText(
      [
        ...DIFF_PREFIX_ARGS,
        ...diffBaseArgs(),
        ...contextArgs(FULL_FILE_CONTEXT),
        "HEAD",
        "--",
        entry.path,
      ],
      viewReadOpts(root, signal),
    );
  } catch (error) {
    // An abort must stay an abort; the fallback is for real failures only.
    if (isGitAbortError(error)) {
      throw error;
    }
    // Unborn HEAD (no commits yet) is the realistic cause — `diff HEAD` is a
    // lock-free read, so index.lock contention can't land here. Rarer repo
    // corruption is conflated into the same content fallback: accepted.
    return [];
  }
  return patchToDiffFiles(patch, `fileview:${entry.path}`, budget);
}

/** Load the staged patch for one file (includes both rename sides when needed). */
export async function loadStagedFileDiff(
  root: string,
  entry: StatusEntry,
  budget: DiffViewBudget,
  context?: number,
  signal?: AbortSignal,
) {
  const patch = await loadRawStagedPatch(root, entry.path, entry.origPath, context, signal);
  return patchToDiffFiles(patch, `staged:${entry.path}`, budget);
}

export const MAX_SYNTHESIZED_PATCH_BYTES = 1024 * 1024;

/**
 * Build the added-file patch for one untracked (or conflicted) worktree file
 * entirely in-process — the previous `git diff --no-index` approach cost one
 * subprocess per untracked file per refresh, which fans out badly.
 * The output matches git's format closely enough for @pierre/diffs.
 */
// The synthesized headers are line-oriented: a path carrying a newline (legal
// in git) would split them and corrupt the patch the renderer parses. Such
// paths render as the binary-style placeholder instead of garbage.
const headerBreaksLine = (filePath: string) => /[\n\r]/.test(filePath);

const addedFileHeader = (filePath: string) =>
  `diff --git a/${filePath} b/${filePath}\nnew file mode 100644\n--- /dev/null\n+++ b/${filePath}\n`;

const binaryPlaceholder = (filePath: string) =>
  `diff --git a/${filePath} b/${filePath}\nnew file mode 100644\nBinary files /dev/null and b/${filePath} differ\n`;

/** Text content → all-added patch (the raw fallback's rendering). */
function addedFilePatchFromText(filePath: string, text: string) {
  if (text === "") {
    return addedFileHeader(filePath); // Empty file: headers only, like git.
  }
  const endsWithNewline = text.endsWith("\n");
  const lines = endsWithNewline ? text.slice(0, -1).split("\n") : text.split("\n");
  const body = lines.map((line) => `+${line}`).join("\n");
  const marker = endsWithNewline ? "" : "\n\\ No newline at end of file";
  return `${addedFileHeader(filePath)}@@ -0,0 +1,${lines.length} @@\n${body}${marker}\n`;
}

export async function synthesizeAddedFilePatch(root: string, filePath: string) {
  if (headerBreaksLine(filePath)) {
    return binaryPlaceholder(filePath.replaceAll("\n", "␤").replaceAll("\r", ""));
  }
  let bytes: Uint8Array;
  try {
    const file = Bun.file(`${root}/${filePath}`);
    if (file.size === 0) {
      return addedFileHeader(filePath); // Empty new file: headers only, like git.
    }
    if (file.size > MAX_SYNTHESIZED_PATCH_BYTES) {
      // Too large to inline; render the binary-style placeholder.
      return binaryPlaceholder(filePath);
    }
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch {
    return "";
  }

  // git's binary heuristic: a NUL in the first 8000 bytes.
  const probe = bytes.subarray(0, 8000);
  if (probe.includes(0)) {
    return binaryPlaceholder(filePath);
  }

  return addedFilePatchFromText(filePath, new TextDecoder().decode(bytes));
}

/** Render one untracked file like an added file (hunk does the same). */
export async function loadUntrackedFileDiff(
  root: string,
  entry: StatusEntry,
  budget: DiffViewBudget,
) {
  const patch = await synthesizeAddedFilePatch(root, entry.path);
  return patchToDiffFiles(patch, `untracked:${entry.path}`, budget);
}

export interface ConflictedDiff {
  files: HunkDiffFile[];
  /** Marker labels when the conflict lens parsed; absent = raw fallback. */
  labels?: { ours: string; theirs: string };
}

/**
 * Conflicted (unmerged) files: git emits combined `diff --cc` output which
 * neither @pierre/diffs nor patch.ts understands (mislabelled paths, no
 * hunks). Instead, the worktree content (the marker-bearing version git
 * wrote) renders through the conflict LENS: current-side vs incoming-side
 * blocks with the merged remainder as context. Anything the lens cannot
 * parse — no markers (delete/modify, symlink sides), binary, too large,
 * malformed structure — falls back to the raw content as an added-file
 * patch; resolving + whole-file staging stays the flow either way.
 */
export async function loadConflictedFileDiff(
  root: string,
  entry: StatusEntry,
  budget: DiffViewBudget,
  context = 3,
): Promise<ConflictedDiff> {
  if (!headerBreaksLine(entry.path)) {
    // Capped at the SAME ceiling the fallback inlines up to, so a file's
    // rendering never flips between full text and the binary placeholder
    // based on which path (lens vs fallback) handled it.
    const read = await readWorktreeFile(root, entry.path, MAX_SYNTHESIZED_PATCH_BYTES);
    if (read.kind === "text") {
      const lens = conflictLensPatch(entry.path, read.text, context);
      if (lens) {
        return {
          files: patchToDiffFiles(lens.patch, `conflicted:${entry.path}`, budget),
          labels: { ours: lens.oursLabel, theirs: lens.theirsLabel },
        };
      }
      // No parseable markers (delete/modify, ambiguous content, symlink):
      // render the text ALREADY READ — re-reading via Bun.file would follow
      // a symlink to its (possibly missing) target instead of showing the
      // conflicting target path readWorktreeFile just returned.
      return {
        files: patchToDiffFiles(
          addedFilePatchFromText(entry.path, read.text),
          `conflicted:${entry.path}`,
          budget,
        ),
      };
    }
  }
  const patch = await synthesizeAddedFilePatch(root, entry.path);
  return { files: patchToDiffFiles(patch, `conflicted:${entry.path}`, budget) };
}

/** Optional trailing pathspecs: scope a bulk diff to a subtree in ONE spawn
 *  (a per-file loop over a big directory floods the process table). */
function pathspecArgs(paths?: readonly string[]) {
  return paths && paths.length > 0 ? ["--", ...paths] : [];
}

/** Load the unstaged patch for the whole tree (or `paths` subtrees). */
export async function loadFullUnstagedDiff(
  root: string,
  budget: DiffViewBudget,
  context?: number,
  paths?: readonly string[],
  signal?: AbortSignal,
) {
  // --diff-filter=u excludes unmerged paths: their combined `diff --cc` output
  // would mis-parse; the caller renders conflicts via loadConflictedFileDiff.
  const patch = await runGitText(
    [
      ...DIFF_PREFIX_ARGS,
      ...diffBaseArgs(),
      ...contextArgs(context),
      "--diff-filter=u",
      ...pathspecArgs(paths),
    ],
    viewReadOpts(root, signal),
  );
  return patchToDiffFiles(patch, "worktree:unstaged", budget);
}

/** Load the staged patch for the whole tree (or `paths` subtrees). */
export async function loadFullStagedDiff(
  root: string,
  budget: DiffViewBudget,
  context?: number,
  paths?: readonly string[],
  signal?: AbortSignal,
) {
  const patch = await runGitText(
    [
      ...DIFF_PREFIX_ARGS,
      ...diffBaseArgs(),
      ...contextArgs(context),
      "--staged",
      ...pathspecArgs(paths),
    ],
    viewReadOpts(root, signal),
  );
  return patchToDiffFiles(patch, "worktree:staged", budget);
}

/** Load the full patch of one commit for the commit view. */
export async function loadCommitPatch(
  root: string,
  hash: string,
  budget: DiffViewBudget,
  context?: number,
  signal?: AbortSignal,
) {
  const patch = await runGitText(
    [
      ...DIFF_PREFIX_ARGS,
      "show",
      "--format=",
      "--no-ext-diff",
      "--no-color",
      ...renameArgs(),
      ...contextArgs(context),
      hash,
    ],
    viewReadOpts(root, signal),
  );
  return patchToDiffFiles(patch, `commit:${hash}`, budget);
}

/**
 * The RAW patch text of one commit — the yank-diff payload. Mirrors
 * loadCommitPatch's git invocation (a/b prefixes, empty --format so only the
 * patch is emitted, merge/rename handling) but returns git's stdout verbatim
 * instead of parsing it into diff files.
 */
export async function loadCommitPatchText(
  root: string,
  hash: string,
  signal?: AbortSignal,
): Promise<string> {
  return runGitText(
    [
      ...DIFF_PREFIX_ARGS,
      "show",
      "--format=",
      "--no-ext-diff",
      "--no-color",
      ...renameArgs(),
      hash,
    ],
    viewReadOpts(root, signal),
  );
}

/** Load the patch of one stash entry for the stash view. */
export async function loadStashPatch(
  root: string,
  ref: string,
  budget: DiffViewBudget,
  context?: number,
  signal?: AbortSignal,
) {
  const patch = await runGitText(
    [
      ...DIFF_PREFIX_ARGS,
      "stash",
      "show",
      "-p",
      "--no-color",
      "--include-untracked",
      ...contextArgs(context),
      ref,
    ],
    viewReadOpts(root, signal),
  );
  return patchToDiffFiles(patch, `stash:${ref}`, budget);
}
