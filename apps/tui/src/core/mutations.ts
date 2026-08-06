import fs from "node:fs/promises";
import path from "node:path";
import { lastActionLabel, runLogged } from "./cmdlog";
import type { PullMode } from "./config";
import {
  createWriteKillToken,
  GitAbortError,
  GitError,
  killStalledWrite,
  revArgs,
  runGit,
  runGitText,
  runKillable,
  type WriteKillToken,
} from "./gitRunner";
import {
  isRebaseInProgress,
  runApplyCustomPatch,
  runMoveToCommit,
  runMoveToIndex,
  runMoveToNewCommit,
  runMoveToNewCommitBefore,
  runRemoveFromCommit,
} from "./patchBuild";
import {
  amendRebaseTodo,
  planAmendRebase,
  planAutosquash,
  planCommitRebase,
  planMoveCommit,
  planRangeRebase,
  PlanError,
  runAutosquashRebase,
  runInteractivePlan,
  runTodoRebase,
  type HistoryAction,
  type InteractivePlan,
} from "./rebase";
import { runRewriteAuthors, type AuthorChange } from "./author";
import { REDO_REFLOG_ACTION, UNDO_REFLOG_ACTION } from "./reflog";
import { readRepoActivity } from "./repo";
import type { RepoActivity, StashEntry, StatusEntry } from "./types";

/**
 * Every repo-mutating command is serialized through one promise chain so two key
 * presses can never race each other into `index.lock` failures. Read commands
 * (status, diffs, logs) intentionally bypass the queue.
 */
let mutationChain: Promise<unknown> = Promise.resolve();

/**
 * A write that has run past the budget without settling. git blocked on a
 * locked signing agent never returns, and one serialized queue means it stops
 * every other git action too — so the stall must explain itself and offer the
 * only honest way out.
 */
export interface StalledWrite {
  /** The user-level operation ("committing"), never the git command — the
   *  command log already carries the command. */
  label: string;
  /** Kill the write's process group, resolving once its children are really
   *  gone. Loses the work in progress, so only the user's explicit answer to
   *  the modal may call it — and the signer unlock must AWAIT it before asking
   *  the same agent (see killStalledWrite). */
  abort: () => Promise<void>;
}

// A module-level subscription rather than a callback src/ui installs: core must
// not import ui. The cmdlog precedent — a no-op when nobody is listening.
const stallListeners = new Set<(stall: StalledWrite | null) => void>();
// Whose stall is currently reported — a settle retracts only its own.
let stalledToken: WriteKillToken | null = null;

/** Subscribe to stall/settle transitions; returns the unsubscribe. */
export function subscribeStalledWrite(listener: (stall: StalledWrite | null) => void) {
  stallListeners.add(listener);
  return () => {
    stallListeners.delete(listener);
  };
}

function notifyStall(next: StalledWrite | null, token: WriteKillToken | null) {
  stalledToken = token;
  for (const listener of stallListeners) {
    // A throwing subscriber must degrade to a missed modal, never take down
    // the git write it was narrating (cmdlog shipped this same fix).
    try {
      listener(next);
    } catch {
      // Display-side failure only.
    }
  }
}

/** How long a write may run before it is reported as stalled. Read PER CALL so
 *  a test can shorten it without import-order games.
 *
 *  Tuned for the WEDGE, not for slowness: a locked signing agent never returns,
 *  so a few extra seconds cost that case nothing, while 3s fired routinely on
 *  healthy pushes over a slow link. Nothing here can distinguish the two, which
 *  is also why the modal's wording never claims the write is stuck. */
function stallBudgetMs() {
  const override = Number(process.env["STAGE_STALL_MS"]);
  return Number.isFinite(override) && override > 0 ? override : 8_000;
}

// The label of the write the chain is running RIGHT NOW (one at a time, by
// construction), or null while it is idle.
let runningWrite: string | null = null;

/**
 * What the queue is running, for the one caller that must not run alongside a
 * write: the signer unlock hands the terminal to gpg, and a second gpg asking
 * the agent while the first still holds its pinentry would block inside a
 * BLOCKING spawnSync — freezing the TUI with nothing left to answer.
 */
export function activeWriteLabel(): string | null {
  return runningWrite;
}

function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  // Captured at ENQUEUE time, not at start: by the time a queued task runs, a
  // later action may already have logged its own label (see lastActionLabel).
  const label = lastActionLabel() ?? "a git write";
  // runLogged: every queued task runs inside the command-log context, so the
  // log's "every mutation shows" claim holds by the same construction as the
  // queue's own invariant — a new write cannot forget to opt in. runKillable
  // does the same for the stall abort's reach into the live subprocess.
  const wrapped = () => {
    const token = createWriteKillToken();
    runningWrite = label;
    const timer = setTimeout(() => {
      notifyStall({ label, abort: () => killStalledWrite(token) }, token);
    }, stallBudgetMs());
    return runLogged(() => runKillable(token, operation))
      .catch((error) => {
        // The user killed it, so the failure is a cancellation — surfacing
        // git's own "exited with code 143" (or the signer's complaint) as an
        // error would blame the tool for what the user just asked for.
        throw token.killed ? new GitAbortError("git write aborted") : error;
      })
      .finally(() => {
        clearTimeout(timer);
        // The next task runs strictly after this finally (it is chained onto
        // it), so clearing unconditionally cannot erase a successor's label.
        runningWrite = null;
        // Retract only OUR OWN stall notice.
        if (stalledToken === token) {
          notifyStall(null, null);
        }
      });
  };
  const next = mutationChain.then(wrapped, wrapped);
  // Keep the chain alive after failures; callers still see their own rejection.
  mutationChain = next.catch(() => undefined);
  return next;
}

/**
 * Is there genuinely no commit yet? The `git rm --cached` fallbacks below wipe
 * index entries, so "the command failed" is nowhere near enough of a reason to
 * reach them: an unwritable worktree file, a corrupt object, index.lock
 * contention — and, since the stall abort exists, a SIGTERM'd git — all raise
 * the same GitError as a missing HEAD. HEAD resolves (exit 0) once a commit
 * exists, so a real repo says no.
 */
async function isUnbornHead(root: string) {
  const head = await runGit(["rev-parse", "-q", "--verify", "HEAD"], {
    cwd: root,
    acceptExitCodes: [0, 1],
  });
  return head.exitCode !== 0;
}

/** Stage one file (tracked or untracked). */
export function stageFile(root: string, entry: StatusEntry) {
  return enqueue(() => runGit(["add", "--", entry.path], { cwd: root }));
}

/** Unstage one file; falls back to `git rm --cached` in repos without commits. */
export function unstageFile(root: string, entry: StatusEntry) {
  return enqueue(async () => {
    try {
      return await runGit(["restore", "--staged", "--", entry.path], { cwd: root });
    } catch (error) {
      // `restore --staged` needs a HEAD to restore from; before the first
      // commit the equivalent is dropping the path from the index entirely.
      // Any OTHER failure must not reach that (see isUnbornHead).
      if (error instanceof GitError && (await isUnbornHead(root))) {
        return runGit(["rm", "--cached", "-q", "--", entry.path], { cwd: root });
      }
      throw error;
    }
  });
}

/** Stage every change including untracked files. */
export function stageAll(root: string) {
  return enqueue(() => runGit(["add", "-A"], { cwd: root }));
}

/** Unstage everything; falls back for repos without commits. */
export function unstageAll(root: string) {
  return enqueue(async () => {
    try {
      return await runGit(["reset", "-q"], { cwd: root });
    } catch (error) {
      // Unborn HEAD only — this fallback empties the whole index.
      if (error instanceof GitError && (await isUnbornHead(root))) {
        return runGit(["rm", "-r", "--cached", "-q", "--", "."], { cwd: root });
      }
      throw error;
    }
  });
}

/**
 * Discard the UNSTAGED half only — lazygit's DiscardUnstagedFileChanges. The
 * index is the source, so on a fully-staged file this is a NO-OP by
 * construction; the caller only offers it where a worktree/index difference
 * actually exists.
 */
export function discardUnstagedFile(root: string, entry: StatusEntry) {
  return enqueue(async () => {
    if (entry.isUntracked) {
      await fs.rm(path.join(root, entry.path), { force: true, recursive: true });
      return;
    }
    await runGit(["restore", "--", entry.path], { cwd: root });
  });
}

/**
 * Discard EVERYTHING for one file, staged included — lazygit's
 * DiscardAllFileChanges, step for step.
 *
 * The unstage FIRST is the whole point: `checkout -- <path>` takes the INDEX as
 * its source, so on a file whose worktree already matches it — which is what
 * "fully staged" means — it exits 0 having done nothing.
 *
 * lazygit's rename branch has no counterpart: loadStatus passes `--no-renames`,
 * so a rename arrives as an independent `D` and `A` pair, each handled below.
 */
export function discardFile(root: string, entry: StatusEntry) {
  return enqueue(async () => {
    const remove = () => fs.rm(path.join(root, entry.path), { force: true, recursive: true });
    if (entry.isUntracked) {
      // recursive: git reports an embedded repo (or ignored-content dir) as one
      // untracked directory entry even with --untracked-files=all.
      await remove();
      return;
    }
    const both = `${entry.index}${entry.worktree}`;
    // Added by BOTH sides of a merge: there is no common version to restore, so
    // keep ours and re-stage it, which is what leaves the tree resolved.
    if (both === "AA") {
      await runGit(["checkout", "--ours", "--", entry.path], { cwd: root });
      await runGit(["add", "--", entry.path], { cwd: root });
      return;
    }
    // Deleted by us, modified by them: the resolution is the delete.
    if (both === "DU") {
      await runGit(["rm", "-q", "--", entry.path], { cwd: root });
      return;
    }
    // lazygit needs `|| HasMergeConflicts` here because its HasStagedChanges
    // excludes "U"; stage does not, since every unmerged shape carries a
    // non-"." index letter — so the conflict cases reset through this test.
    if (entry.index !== ".") {
      await runGit(["reset", "-q", "--", entry.path], { cwd: root });
    }
    // Deleted by both, or added by US while they deleted: the reset above is the
    // whole resolution — nothing is left to restore or remove.
    if (both === "DD" || both === "AU") {
      return;
    }
    // Added with no HEAD version to restore, so discarding means deleting. The
    // WORKTREE letter decides, as lazygit's file.Added does (models/file.go:159
    // — `unstagedChange == "A" || !tracked`): `UA`, added by THEM, is an A on
    // that side only, and reading the index letter alone left it to fall
    // through to a checkout of a path the reset had just de-registered.
    if (entry.index === "A" || entry.worktree === "A") {
      // NOT recursive, unlike the untracked branch: an index entry is always a
      // file, and this path can be a DIRECTORY that replaced it since — whose
      // untracked contents are their own rows, which this confirm never named.
      await fs.rm(path.join(root, entry.path), { force: true });
      return;
    }
    await runGit(["checkout", "--", entry.path], { cwd: root });
  });
}

/**
 * Discard EVERYTHING (the `D` menu's nuke): `reset --hard` drops staged and
 * unstaged changes to tracked files, then `clean -fd` deletes untracked files
 * and dirs. Ignored files SURVIVE — that is `-fd`, not `-fdx`; the pristine
 * wipe is `cleanUntracked({ ignored: true })`.
 *
 * Unborn-HEAD fallback per unstageAll: before the first commit there is no HEAD
 * to reset onto (git errors), so drop whatever is in the index and let clean
 * sweep the now-entirely-untracked tree — semantically the same "discard all".
 */
export function discardAllChanges(root: string) {
  return enqueue(async () => {
    try {
      await runGit(["reset", "--hard", "-q"], { cwd: root });
    } catch (error) {
      if (!(error instanceof GitError)) {
        throw error;
      }
      // ONLY an unborn HEAD (no commit to reset onto) is a tolerable reset
      // failure: anything else must NOT fall through to the index wipe + clean
      // below, which would delete the whole tracked tree.
      if (!(await isUnbornHead(root))) {
        throw error;
      }
      // 128 tolerated: an empty index (untracked-only unborn repo) has nothing
      // to drop — clean below still sweeps the working tree.
      await runGit(["rm", "-r", "--cached", "-q", "--", "."], {
        cwd: root,
        acceptExitCodes: [0, 128],
      });
    }
    await runGit(["clean", "-fd"], { cwd: root });
  });
}

/**
 * Discard UNSTAGED changes to tracked files (`restore -- .`): every worktree
 * modification is reverted from the index, so STAGED changes survive (the
 * worktree just returns to the index's content) and untracked files are left
 * alone — deleting them is cleanUntracked's job, never a side effect. The UI
 * gates on a non-empty affected set, so the index has a source to restore from.
 */
export function discardUnstagedChanges(root: string) {
  return enqueue(() => runGit(["restore", "--", "."], { cwd: root }));
}

/**
 * Delete untracked files and dirs (`clean -fd`), plus ignored ones when
 * `ignored` is set (`-fdx`). Nested git repositories survive either way — clean
 * skips them without `-ff`, which previewClean mirrors so the confirm can't
 * overpromise.
 */
export function cleanUntracked(root: string, options: { ignored: boolean }) {
  return enqueue(() => runGit(["clean", options.ignored ? "-fdx" : "-fd"], { cwd: root }));
}

/**
 * The paths a `clean -fd`/`-fdx` would delete, as a dry-run READ (bypasses the
 * mutation queue). Built from `ls-files --others` plumbing rather than parsed
 * `clean -n` prose (the no-prose-detection convention): `--directory` collapses
 * a wholly-untracked dir into one entry the way clean reports it, and
 * `--exclude-standard` drops ignored paths unless `ignored` asks to include
 * them. `-z` emits literal NUL-separated paths (DIFF_PREFIX_ARGS exempt, like
 * `--numstat -z`). Nested git repos are filtered out — clean without `-ff`
 * SKIPS them, so listing them would promise a delete that does not happen.
 */
export async function previewClean(root: string, options: { ignored: boolean }): Promise<string[]> {
  const args = ["ls-files", "--others", "--directory", "-z"];
  if (!options.ignored) {
    args.push("--exclude-standard");
  }
  const raw = await runGitText(args, { cwd: root });
  const entries = raw.split("\0").filter(Boolean);
  const kept: string[] = [];
  for (const entry of entries) {
    // A collapsed directory entry that is itself a git repo (holds a .git):
    // `clean` without -ff leaves it, so the preview must too.
    if (entry.endsWith("/")) {
      const isRepo = await fs
        .stat(path.join(root, entry, ".git"))
        .then(() => true)
        .catch(() => false);
      if (isRepo) {
        continue;
      }
    }
    kept.push(entry);
  }
  return kept;
}

/**
 * A gitignore pattern for one literal path, lazygit's escapeFilename with two
 * deliberate additions: `?` (an fnmatch wildcard — `file?abc` would also
 * ignore `file1abc`) and `\` (a file `a\b` would yield `\b` = an escaped b).
 * The leading `/` anchors to the repo root — without it `/foo` also matches
 * `bar/foo`. Anchoring also makes a leading `!`/`#` harmless, but they are
 * escaped anyway (lazygit's regex shape, and belt over suspenders).
 */
export function gitignorePattern(filePath: string): string {
  return "/" + filePath.replace(/^[!#]|[[\]*?\\]/g, (match) => `\\${match}`);
}

/**
 * lazygit's `i`: append the file's pattern to .gitignore (or the repo's
 * private .git/info/exclude). An already-TRACKED file needs the real work —
 * gitignore does nothing to tracked files, so it is unstaged and dropped from
 * the index first (`git rm -r --cached`; the file itself stays on disk). The
 * UI confirms that case before calling.
 */
export function addToIgnoreFile(
  root: string,
  filePath: string,
  options: { exclude: boolean; tracked: boolean },
) {
  return enqueue(async () => {
    if (options.tracked) {
      await runGit(["reset", "-q", "--", filePath], { cwd: root, acceptExitCodes: [0, 1, 128] });
      // 128 tolerated: a STAGED-BUT-UNCOMMITTED file (index A) is already
      // fully unstaged by the reset above, so the rm finds no index entry —
      // that is success, not failure. (Deliberately better than lazygit,
      // which classifies A/AM as untracked and leaves them IN the index:
      // an "ignored" file that still commits.)
      await runGit(["rm", "-r", "--cached", "-q", "--", filePath], {
        cwd: root,
        acceptExitCodes: [0, 128],
      });
    }
    let target: string;
    if (options.exclude) {
      // --absolute-git-dir is worktree-safe (rebase.ts precedent); .git/info
      // may not exist in a fresh clone.
      const gitDir = (await runGitText(["rev-parse", "--absolute-git-dir"], { cwd: root })).trim();
      const infoDir = path.join(gitDir, "info");
      await fs.mkdir(infoDir, { recursive: true });
      target = path.join(infoDir, "exclude");
    } else {
      target = path.join(root, ".gitignore");
    }
    // The append must start on its OWN line: a file without a trailing
    // newline would otherwise concatenate the pattern onto the last entry.
    let existing = "";
    try {
      existing = await fs.readFile(target, "utf8");
    } catch {
      // Missing file: created by the write below.
    }
    const separator = existing !== "" && !existing.endsWith("\n") ? "\n" : "";
    await fs.appendFile(target, `${separator}${gitignorePattern(filePath)}\n`);
  });
}

export interface ApplyPatchOptions {
  cached?: boolean;
  reverse?: boolean;
}

/** Apply an engine-built patch via stdin (stage/unstage/discard hunks and lines). */
export function applyPatch(root: string, patchText: string, options: ApplyPatchOptions) {
  const args = ["apply", "--whitespace=nowarn"];
  if (options.cached) {
    args.push("--cached");
  }
  if (options.reverse) {
    args.push("--reverse");
  }
  args.push("-");
  return enqueue(() => runGit(args, { cwd: root, input: patchText }));
}

/** Create (or amend) a commit with the given message, passed via stdin. */
export function commit(
  root: string,
  message: string,
  options: { amend?: boolean; skipHooks?: boolean } = {},
) {
  const args = ["commit", "--cleanup=strip", "-F", "-"];
  if (options.amend) {
    args.push("--amend");
  }
  // EXPLICIT-ONLY (the `w` binding): unlike lazygit, a message prefix never
  // silently routes a plain commit around its hooks.
  if (options.skipHooks) {
    args.push("--no-verify");
  }
  return enqueue(() => runGit(args, { cwd: root, input: message }));
}

/** HEAD's full message, used to prefill the amend editor. */
export function headCommitMessage(root: string) {
  return commitMessage(root, "HEAD");
}

// ── branches ──────────────────────────────────────────────────────────────────

export function checkoutBranch(root: string, name: string) {
  return enqueue(() => runGit(["checkout", name], { cwd: root }));
}

/** Force-checkout: --force overwrites local changes (the `F` binding, gated by
 *  a requireYes confirm), unlike the plain checkout that git refuses on a dirty
 *  tree. */
export function forceCheckoutBranch(root: string, name: string) {
  return enqueue(() => runGit(["checkout", "--force", name], { cwd: root }));
}

/** Create a branch off `from` and check it out. */
export function createBranch(root: string, name: string, from: string) {
  return enqueue(() => runGit(["checkout", "-b", name, from], { cwd: root }));
}

/**
 * lazygit's `-`: check out the branch you were on before this one. @{-1}
 * resolved via --symbolic-full-name names a BRANCH when the previous checkout
 * was one (empty/failing output = it was detached, or there is no history);
 * the bare `checkout -` fallback then restores whatever it was, exactly as
 * lazygit falls back. Returns the label for the notice.
 */
export function checkoutPreviousBranch(root: string): Promise<string> {
  return enqueue(async () => {
    const previous = await runGit(["rev-parse", "--symbolic-full-name", "@{-1}"], {
      cwd: root,
      acceptExitCodes: [0, 128], // 128 = no previous checkout to name
    });
    const ref = previous.exitCode === 0 ? previous.stdout.trim() : "";
    if (ref.startsWith("refs/heads/")) {
      const name = ref.slice("refs/heads/".length);
      await runGit(["checkout", name], { cwd: root });
      return name;
    }
    await runGit(["checkout", "-"], { cwd: root });
    return "previous location";
  });
}

// `--`: same as deleteBranch. The upstream itself rides inside the `=`, where
// no spelling of it can parse as an option.
export function setUpstream(root: string, branch: string, upstream: string) {
  return enqueue(() =>
    runGit(["branch", `--set-upstream-to=${upstream}`, "--", branch], { cwd: root }),
  );
}

/** Errors when the branch has none — the caller only offers this when one
 *  exists, so a failure here is a real race, not a no-op. */
export function unsetUpstream(root: string, branch: string) {
  return enqueue(() => runGit(["branch", "--unset-upstream", "--", branch], { cwd: root }));
}

// `--`: same as deleteTag, or a leading-dash branch name is undeletable.
export function deleteBranch(root: string, name: string, options: { force?: boolean } = {}) {
  return enqueue(() => runGit(["branch", options.force ? "-D" : "-d", "--", name], { cwd: root }));
}

export function renameBranch(root: string, oldName: string, newName: string) {
  return enqueue(() => runGit(["branch", "-m", oldName, newName], { cwd: root }));
}

export type MergeVariant = "default" | "no-ff" | "squash";

const MERGE_VARIANT_ARGS: Record<MergeVariant, string[]> = {
  default: [],
  "no-ff": ["--no-ff"],
  squash: ["--squash"],
};

/**
 * Merge the named branch into the current one (lazygit's merge menu:
 * regular / non-fast-forward / squash). Regular and no-ff conflicts surface
 * via repo activity (MERGE_HEAD); a conflicted SQUASH merge writes NO
 * MERGE_HEAD (probed — only SQUASH_MSG/MERGE_MSG), so its caller must
 * intercept via the SQUASH_MSG marker instead.
 */
export function mergeBranch(root: string, name: string, variant: MergeVariant = "default") {
  return enqueue(() =>
    runGit(["merge", "--no-edit", ...MERGE_VARIANT_ARGS[variant], name], { cwd: root }),
  );
}

// ── tags ──────────────────────────────────────────────────────────────────────

/**
 * Whether git signs EVERY tag here (tag.gpgSign, from any config scope). A signed
 * lightweight tag is a contradiction — signing needs a tag OBJECT — so git
 * answers `git tag <name>` by demanding a message. tag.forceSignAnnotated is
 * deliberately NOT consulted: it only signs tags that are already annotated, so
 * it never turns a lightweight create into a message prompt.
 */
async function tagSigningEnabled(root: string) {
  try {
    const result = await runGit(["config", "--get", "--type=bool", "tag.gpgSign"], {
      cwd: root,
      acceptExitCodes: [0, 1], // 1 = unset. --type=bool normalizes yes/on/1.
    });
    return result.stdout.trim() === "true";
  } catch {
    // A malformed value: let `git tag` itself report it rather than guessing.
    // The pinned GIT_EDITOR below keeps that fallback from hanging.
    return false;
  }
}

/**
 * Annotated when given a message, lightweight otherwise — git's own distinction,
 * inferred rather than asked. The message goes over stdin like commit(): no argv
 * length ceiling, and --cleanup=strip matches how we write commit messages.
 *
 * `--` before the name is load-bearing: a user-typed name starting with a dash
 * would otherwise be parsed as a flag, and `-a` in particular turns a
 * lightweight create into an annotated one that opens an EDITOR and hangs us
 * (stdin is closed). With the separator git rejects the name outright.
 */
export function createTag(root: string, name: string, ref: string, message?: string) {
  return enqueue(async () => {
    // With tag.gpgSign set, a lightweight create still has to become a tag object
    // for the signature to live on — so git wants a message and opens an editor.
    // That editor would hang us INSIDE the mutation queue, stopping every later
    // write. Supply the message up front instead (empty is accepted, and keeps
    // the lightweight intent) so git never asks. This is what lazygit's
    // `description != "" || GetGpgTagSign()` is really guarding against.
    const annotate = message !== undefined || (await tagSigningEnabled(root));
    const args = annotate
      ? ["tag", "--cleanup=strip", "-a", "-F", "-", "--", name, ref]
      : ["tag", "--", name, ref];
    return runGit(args, {
      cwd: root,
      input: annotate ? (message ?? "") : undefined,
      // Belt and braces: no branch above should reach an editor, but a hang here
      // wedges the whole write chain, so make it impossible rather than unlikely.
      // `true` exits 0 with no message, turning a hang into "fatal: no tag message?".
      env: { GIT_EDITOR: "true" },
    });
  });
}

// `--` so a hostile ref stays REMOVABLE once revArgs refuses to diff or log it.
// Deletion takes a ref NAME, not a revision, so `--` is the right guard here.
export function deleteTag(root: string, name: string) {
  return enqueue(() => runGit(["tag", "-d", "--", name], { cwd: root }));
}

/** Publish one tag. The ref is fully qualified: a bare name is ambiguous with a
 *  branch of the same name, and git would push the branch. */
export function pushTag(root: string, remote: string, name: string) {
  return enqueue(() =>
    runGit(["push", "--porcelain", "--", remote, `refs/tags/${name}`], { cwd: root }),
  );
}

/** Check out a tag, detaching HEAD. Fully qualified for the same reason as
 *  pushTag — `git checkout v1` prefers a BRANCH named v1 over the tag, which is a
 *  correctness difference, not a naming one. */
export function checkoutTag(root: string, name: string) {
  return enqueue(() => runGit(["checkout", `refs/tags/${name}`], { cwd: root }));
}

// ── identity ────────────────────────────────────────────────────────────────

/**
 * Write user.name / user.email at one scope — repo = the local .git/config
 * (git's default write target, so a bare `git config`), global = ~/.gitconfig
 * (--global). ONE runGit per PROVIDED key: an omitted field leaves that key
 * untouched (v1 is an identity editor, not a config unsetter). Through enqueue
 * + the command log like the submodule config writes.
 */
export function setIdentity(
  root: string,
  scope: "repo" | "global",
  changes: { name?: string; email?: string },
) {
  return enqueue(async () => {
    const scopeArgs = scope === "global" ? ["--global"] : [];
    if (changes.name !== undefined) {
      await runGit(["config", ...scopeArgs, "user.name", changes.name], { cwd: root });
    }
    if (changes.email !== undefined) {
      await runGit(["config", ...scopeArgs, "user.email", changes.email], { cwd: root });
    }
  });
}

export interface ShellCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Resolve once every currently-queued mutation has finished — a barrier for
 *  work that must run AFTER in-flight writes but NOT inside the queue. */
export function drainMutations(): Promise<void> {
  return enqueue(async () => {});
}

/**
 * Run a resolved custom command (already interpolated).
 * DELIBERATELY NOT enqueued — one of TWO documented exceptions to the "every
 * mutation goes through enqueue" invariant (the other is the terminal-handover
 * verbs, `C` commit-with-editor and `<c-t>` difftool, which run through the
 * shell's runExternal for the same reasons and are safe for an extra one:
 * spawnSync BLOCKS the JS thread, so nothing can enqueue underneath the
 * child). A custom command is user-triggered
 * (gated by the confirm preview) and may run for a long time (a test suite), so
 * putting it in the write chain would freeze staging/commits, and a hung
 * command (a git editor, a backgrounded daemon) would wedge the chain forever.
 * The caller drains the queue first, so a rare index.lock race with a
 * concurrent internal write is the worst case — a git error notice, never
 * corruption. GIT_EDITOR/GIT_SEQUENCE_EDITOR are pinned so a git subcommand
 * that would open an editor fails fast on the closed stdin instead of hanging;
 * an interactive command must use the "terminal" output mode (real tty).
 */
export async function runCustomShellCommand(
  root: string,
  command: string,
): Promise<ShellCommandResult> {
  const proc = Bun.spawn(["/bin/sh", "-c", command], {
    cwd: root,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true" },
  });
  // Drain both pipes concurrently (a full pipe on one must not block the
  // other), but resolve on the foreground EXIT, not pipe EOF — a backgrounded
  // child can hold the pipes open, and waiting for that would hang the result.
  const stdoutP = new Response(proc.stdout).text().catch(() => "");
  const stderrP = new Response(proc.stderr).text().catch(() => "");
  const exitCode = await proc.exited;
  const capped = <T>(promise: Promise<T>, fallback: T) =>
    Promise.race([promise, new Promise<T>((resolve) => setTimeout(() => resolve(fallback), 200))]);
  const [stdout, stderr] = await Promise.all([capped(stdoutP, ""), capped(stderrP, "")]);
  return { exitCode, stdout, stderr };
}

/**
 * Rebase the current branch onto the named one (the menu's SIMPLE item).
 * Conflicts surface via repo activity. `fromBase` transplants an explicit range
 * instead of rebasing the whole branch — the mark-rebase-base flow.
 */
export function rebaseBranch(root: string, onto: string, fromBase?: string) {
  // --rebase-merges: a replayed range containing merge commits gets its
  // topology re-created instead of silently linearized (lazygit passes it on
  // every rebase). The interactive paths (rebase.ts) still REFUSE merge ranges
  // instead — our GIT_SEQUENCE_EDITOR todos are flat pick lists and do not
  // speak the label/reset/merge dialect --rebase-merges generates.
  // --autostash: a dirty tree must not block the rebase; runAction already
  // detects git's exit-0 "autostash resulted in conflicts" outcome. No --empty
  // flag: unlike --interactive (runTodoRebase, default stop → stall), a plain
  // rebase defaults to --empty=drop and never halts — git's default matches
  // lazygit's r here, and keep would strand empty commits.
  // fromBase → `--onto <onto> <fromBase>`: EXCLUSIVE boundary — commits
  // strictly ABOVE fromBase replay onto `onto` (lazygit passes the marked
  // commit as <upstream>, same semantics), leaving fromBase and below behind.
  //
  // Deliberately NOT passed (divergences from lazygit, keep this trail):
  //  · --keep-empty — a non-interactive rebase drops already-empty commits
  //    (--empty=drop); lazygit keeps them only because its pipeline is always
  //    --interactive. Accepted difference.
  //  · --no-autosquash — a no-op for a non-interactive rebase.
  //  · Pull mode (`git pull --rebase`) is a separate path, untouched.
  return enqueue(() =>
    runGit(
      [
        "rebase",
        "--rebase-merges",
        "--autostash",
        // A branch named `--exec=<cmd>` in the rev slot is CODE EXECUTION, not
        // just a bad rev. `--onto` consumes its value as a flag argument, so
        // only the positional base needs guarding there.
        ...(fromBase ? ["--onto", onto, ...revArgs(fromBase)] : revArgs(onto)),
      ],
      { cwd: root },
    ),
  );
}

/**
 * Rewrite one worktree file through the SAME serialized chain as git writes:
 * a conflict-resolution write must never race a `rebase --continue` (or any
 * mutation) into the middle of the file. `mutate` sees the file's current
 * text and returns the replacement, or null to decline (e.g. the content no
 * longer matches what the caller displayed); the boolean reports whether a
 * write happened.
 */
export function rewriteWorktreeFile(
  root: string,
  filePath: string,
  mutate: (text: string) => string | null,
): Promise<boolean> {
  // Same guard as blob.ts's one path-assembly point: repo-relative only.
  if (path.isAbsolute(filePath) || filePath.split("/").includes("..")) {
    return Promise.resolve(false);
  }
  return enqueue(async () => {
    const absolute = path.join(root, filePath);
    let raw: Buffer;
    try {
      raw = await fs.readFile(absolute);
    } catch {
      // The file vanished (an abort deleted it mid-flight): decline, same as
      // any other changed-underneath outcome — never surface a raw ENOENT.
      return false;
    }
    const text = raw.toString("utf8");
    // A lossy decode (latin1 etc. — NUL-free, so it classifies as "text")
    // would write U+FFFD over every unrepresentable byte in the WHOLE file,
    // not just the mutated region. Decline instead of corrupting.
    if (!Buffer.from(text, "utf8").equals(raw)) {
      return false;
    }
    const next = mutate(text);
    if (next === null) {
      return false;
    }
    await fs.writeFile(absolute, next);
    return true;
  });
}

// The one place that knows which git command aborts, continues, or skips each
// paused operation: merge concludes by committing (there is no `merge
// --continue` equivalent here) and bisect has no conflict-continue at all.
// Skip exists only where git ships `--skip` — a merge folds ALL sides into one
// commit, so there is nothing to skip past.
const ACTIVITY_COMMANDS: Record<
  Exclude<RepoActivity, "normal">,
  { abort: string[]; continue?: string[]; skip?: string[] }
> = {
  merging: { abort: ["merge", "--abort"], continue: ["commit", "--no-edit"] },
  rebasing: {
    abort: ["rebase", "--abort"],
    continue: ["rebase", "--continue"],
    skip: ["rebase", "--skip"],
  },
  "cherry-picking": {
    abort: ["cherry-pick", "--abort"],
    continue: ["cherry-pick", "--continue"],
    skip: ["cherry-pick", "--skip"],
  },
  reverting: {
    abort: ["revert", "--abort"],
    continue: ["revert", "--continue"],
    skip: ["revert", "--skip"],
  },
  bisecting: { abort: ["bisect", "reset"] },
};

/** Abort whichever multi-step operation is currently in progress. */
export function abortOperation(root: string, activity: RepoActivity) {
  if (activity === "normal") {
    return Promise.resolve(null);
  }
  const args = ACTIVITY_COMMANDS[activity].abort;
  return enqueue(() => runGit(args, { cwd: root }));
}

// ── history editing (phase 4) ─────────────────────────────────────────────────

/** Apply one history action to one commit via a planned interactive rebase. */
function historyEdit(root: string, sha: string, action: HistoryAction, message?: string) {
  return enqueue(async () => {
    const plan = await planCommitRebase(root, sha, action);
    if ("error" in plan) {
      throw new PlanError(plan.error);
    }
    return runTodoRebase(root, plan, message !== undefined ? { message } : {});
  });
}

/**
 * Execute a rebase-plan editor plan. The plan builder/runner lives in
 * rebase.ts; the QUEUEING lives here — the editor's execute used to call
 * runInteractivePlan directly, a write outside the queue (and therefore
 * invisible to the command log, which piggybacks on enqueue's context).
 */
export function executeInteractivePlan(root: string, plan: InteractivePlan) {
  return enqueue(() => runInteractivePlan(root, plan));
}

// ── custom patch building (the verbs; choreography in patchBuild.ts) ─────────

/** The rebase verbs demand a clean tree (see patchBuild.ts's header): the
 *  UI refuses first, this is the belt for direct/API callers. */
async function requireCleanTree(root: string) {
  // A paused rebase also dirties the tree — name the real blocker first, or
  // the "commit or stash" advice would be actively wrong mid-conflict.
  if (await isRebaseInProgress(root)) {
    throw new Error("finish the current operation first (m for options)");
  }
  // --untracked-files=no: untracked files provably do not interfere (git
  // rebases straight past them and leaves them alone — verified), and
  // counting them made a stray scratch file silently disable every verb.
  const status = await runGitText(
    ["status", "--porcelain", "--untracked-files=no", "--ignore-submodules=all"],
    {
      cwd: root,
    },
  );
  if (status.trim() !== "") {
    throw new Error("commit or stash your changes first");
  }
}

export function applyCustomPatch(root: string, patchText: string, reverse: boolean) {
  return enqueue(() => runApplyCustomPatch(root, patchText, reverse));
}

export function removePatchFromCommit(root: string, sha: string, patchText: string) {
  return enqueue(async () => {
    await requireCleanTree(root);
    await runRemoveFromCommit(root, sha, patchText);
  });
}

export function movePatchToIndex(root: string, sha: string, patchText: string) {
  return enqueue(async () => {
    await requireCleanTree(root);
    await runMoveToIndex(root, sha, patchText);
  });
}

export function movePatchToNewCommit(
  root: string,
  sha: string,
  patchText: string,
  message: string,
) {
  return enqueue(async () => {
    await requireCleanTree(root);
    await runMoveToNewCommit(root, sha, patchText, message);
  });
}

export function movePatchToNewCommitBefore(
  root: string,
  sha: string,
  patchText: string,
  message: string,
) {
  return enqueue(async () => {
    await requireCleanTree(root);
    await runMoveToNewCommitBefore(root, sha, patchText, message);
  });
}

export function movePatchToCommit(
  root: string,
  sourceSha: string,
  destSha: string,
  patchText: { forward: string; reverse: string },
) {
  return enqueue(async () => {
    await requireCleanTree(root);
    await runMoveToCommit(root, sourceSha, destSha, patchText);
  });
}

/** Rewrite one commit's message (any commit on the branch, not just HEAD). */
export function rewordCommit(root: string, sha: string, message: string) {
  return historyEdit(root, sha, "reword", message);
}

/** Meld a commit into its parent, keeping both messages. */
export function squashCommit(root: string, sha: string) {
  return historyEdit(root, sha, "squash");
}

/** Meld a commit into its parent, discarding the melded commit's message. */
export function fixupCommit(root: string, sha: string) {
  return historyEdit(root, sha, "fixup");
}

/** Remove one commit from history. */
export function dropCommit(root: string, sha: string) {
  return historyEdit(root, sha, "drop");
}

/** Move one commit a single step through history via a planned rebase. */
export function moveCommit(root: string, sha: string, direction: "up" | "down") {
  return enqueue(async () => {
    const plan = await planMoveCommit(root, sha, direction);
    if ("error" in plan) {
      throw new PlanError(plan.error);
    }
    return runTodoRebase(root, plan);
  });
}

/** Apply one action to a RANGE selection in a single rebase (lazygit's range
 *  verbs). `shas` in panel order (newest first); the plan self-validates. */
export function editCommitRange(
  root: string,
  shas: readonly string[],
  action: "squash" | "fixup" | "drop",
) {
  return enqueue(async () => {
    const plan = await planRangeRebase(root, shas, action);
    if ("error" in plan) {
      throw new PlanError(plan.error);
    }
    return runTodoRebase(root, plan);
  });
}

/**
 * Meld the staged changes into an arbitrary commit (lazygit's amend-into):
 * validate the replay first (a refused plan touches nothing), commit the
 * index as a temporary fixup commit, then rebase it to sit directly after
 * its target. One enqueue end-to-end, so no other mutation can interleave
 * between the fixup commit and the rebase that consumes it. If the replay
 * conflicts and the user aborts, the fixup! commit remains at HEAD (same as
 * lazygit) — visible in the commits panel, recoverable with a soft reset.
 */
export function amendIntoCommit(root: string, sha: string) {
  return enqueue(async () => {
    const plan = await planAmendRebase(root, sha);
    if ("error" in plan) {
      throw new PlanError(plan.error);
    }
    // --no-verify: this commit is internal plumbing the rebase consumes, and
    // hook side effects (auto-format + re-stage) would fold content the user
    // never staged into the amend. The rebase replay runs no hooks either way.
    await runGit(["commit", "--no-verify", "--fixup", sha], { cwd: root });
    const fixupSha = (await runGitText(["rev-parse", "HEAD"], { cwd: root })).trim();
    try {
      return await runTodoRebase(root, amendRebaseTodo(plan, sha, fixupSha));
    } catch (error) {
      // A conflict pauses the rebase with HEAD detached mid-replay; any other
      // failure makes git self-abort back to the branch — with the temporary
      // fixup commit still at its tip. Only in that case, drop it so the
      // staged changes return to the index instead of hiding in a stray
      // fixup! commit.
      const head = (await runGitText(["rev-parse", "HEAD"], { cwd: root })).trim();
      if (head === fixupSha) {
        await runGit(["reset", "--soft", "HEAD^"], { cwd: root });
      }
      throw error;
    }
  });
}

/**
 * Commit the STAGED changes as a `fixup! <target subject>` commit (lazygit's
 * create-fixup-commit). Unlike amendIntoCommit's temporary plumbing commit
 * this one PERSISTS as a real commit until an autosquash consumes it, so
 * hooks run like any user-visible commit (no --no-verify). Nothing-staged is
 * guarded in the UI; git's own refusal covers a bypass.
 */
export function createFixupCommit(root: string, sha: string) {
  return enqueue(() => runGit(["commit", "--fixup", sha], { cwd: root }));
}

/**
 * Squash every fixup!/squash!/amend! commit in `sha^..HEAD` onto its target
 * (lazygit's squash-all-above-fixup-commits). Plan (which refuses merges,
 * off-branch targets, and fixup-free ranges) and rebase share one enqueue, so
 * no other mutation can slip between validation and execution.
 */
export function autosquashFixups(root: string, sha: string) {
  return enqueue(async () => {
    const plan = await planAutosquash(root, sha);
    if ("error" in plan) {
      throw new PlanError(plan.error);
    }
    return runAutosquashRebase(root, plan);
  });
}

export type ResetMode = "soft" | "mixed" | "hard";

/** Reset the current branch to a commit. Hard resets are confirmed by the UI. */
export function resetToCommit(root: string, sha: string, mode: ResetMode) {
  return enqueue(() => runGit(["reset", `--${mode}`, sha], { cwd: root }));
}

/** Create a new commit that reverts the given one. A merge commit needs its
 *  kept side named: -m 1 = the first parent, the mainline in practically
 *  every workflow (lazygit hardcodes the same rule — no parent picker). */
export function revertCommit(root: string, sha: string, isMerge = false) {
  return enqueue(() =>
    runGit(["revert", "--no-edit", ...(isMerge ? ["-m", "1"] : []), sha], { cwd: root }),
  );
}

/** Revert a whole range selection (lazygit's range revert): one `git revert`
 *  with every sha, newest first — each revert then applies onto a tree the
 *  previous one already unwound, so intra-range dependencies can't conflict
 *  with themselves. */
export function revertCommits(root: string, shas: readonly string[]) {
  return enqueue(() => runGit(["revert", "--no-edit", ...shas], { cwd: root }));
}

/** Apply one commit from another branch onto the current one. */
export function cherryPick(root: string, sha: string) {
  return enqueue(() => runGit(["cherry-pick", sha], { cwd: root }));
}

/** The picks LANDED; the outcome distinguishes a clean finish from a dirty-tree
 *  restore that conflicted (the stash is kept in that case, never popped). A
 *  PICK conflict throws instead — CHERRY_PICK_HEAD is left for the interceptor. */
export interface CherryPickResult {
  outcome: "clean" | "popConflict";
}

/**
 * Paste the cherry-pick copy buffer onto HEAD (lazygit's CherryPickCommits): one
 * multi-sha cherry-pick, wrapped in an optional autostash dance for a dirty tree.
 * The whole dance is ONE enqueue slot, so no other write interleaves between the
 * stash push, the pick, and the pop.
 *
 * `shas` are OLDEST-FIRST (the caller reverses the newest-first buffer) — git
 * replays them in argument order, so oldest-first reproduces the source history.
 *
 * `--allow-empty --keep-redundant-commits` keeps an already-applied commit as an
 * empty commit instead of aborting the sequence; `--keep-redundant-commits` is
 * the pre-2.45 spelling of `--empty=keep` and works on every supported git, so
 * no version probe.
 *
 * `-m1` (the first-parent side) is passed when the buffer contains a merge. git
 * then requires EVERY sha to be a merge, so a mixed merge/non-merge set fails —
 * the same limitation lazygit ships.
 *
 * Stash dance (lazygit parity): a dirty tracked tree is stashed before the pick
 * and popped after. On a PICK conflict the pick throws with the stash KEPT (not
 * popped) — the entry stays visible so the user can abort and recover it. On a
 * POP conflict the picks already landed, so the whole action does not fail; the
 * outcome signals `popConflict` and the stash survives.
 */
export function cherryPickCommits(
  root: string,
  shas: readonly string[],
  opts: { hasMerge: boolean },
): Promise<CherryPickResult> {
  return enqueue(async () => {
    const args = ["cherry-pick", "--allow-empty", "--keep-redundant-commits"];
    if (opts.hasMerge) {
      args.push("-m1");
    }
    args.push(...shas);

    let stashed = false;
    if (await isDirtyIgnoringSubmodules(root)) {
      const before = await refsStashTip(root);
      try {
        await runGit(["stash", "push", "-m", "stage: auto-stash before cherry-pick"], {
          cwd: root,
        });
      } catch (error) {
        // An intent-to-add entry makes `stash push` refuse ("Entry not
        // uptodate. Cannot merge.") with the tree untouched — refuse the paste
        // with guidance instead of git's cryptic line (the withAutostash rule).
        const first =
          error instanceof GitError ? (error.message.split("\n")[0] ?? "") : String(error);
        throw new Error(`cannot auto-stash before cherry-pick (${first}) — stash or commit first`);
      }
      // Only pop what this push verifiably created (refs/stash before/after) —
      // a push with nothing it can stash (e.g. only a dirty submodule pointer)
      // exits 0 with NO stash, and popping then would destroy the user's
      // unrelated top stash.
      stashed = (await refsStashTip(root)) !== before;
    }
    // A pick conflict throws here (CHERRY_PICK_HEAD left for the interceptor);
    // we deliberately do NOT pop — the stash stays visible for recovery.
    await runGit(args, { cwd: root });
    if (stashed) {
      // Detect the pop conflict by exit code, never stderr prose: a conflicting
      // pop exits non-zero and leaves the stash entry in place.
      const pop = await runGit(["stash", "pop", "-q"], { cwd: root, acceptExitCodes: [0, 1] });
      if (pop.exitCode !== 0) {
        return { outcome: "popConflict" };
      }
    }
    return { outcome: "clean" };
  });
}

/** Whether pressing "continue" is meaningful for this activity. */
export function canContinueOperation(activity: RepoActivity) {
  return activity !== "normal" && ACTIVITY_COMMANDS[activity].continue !== undefined;
}

/**
 * Continue whichever multi-step operation is paused on resolved conflicts.
 * GIT_EDITOR=true accepts whatever message git proposes for the continued
 * commit instead of blocking on a terminal editor the TUI can't show.
 * This stays correct for the rebase-plan editor's rewords — which a
 * multi-action plan CAN pause before — because a plan reword rides an
 * `exec git commit --amend -F <durable file>` (runInteractivePlan), so its
 * message comes from the file, never from GIT_EDITOR. GIT_EDITOR=true only
 * ever accepts git's own combined/default messages (squash, plain continue).
 */
export function continueOperation(root: string, activity: RepoActivity) {
  const args = activity === "normal" ? undefined : ACTIVITY_COMMANDS[activity].continue;
  if (!args) {
    return Promise.resolve(null);
  }
  return enqueue(() => runGit(args, { cwd: root, env: { GIT_EDITOR: "true" } }));
}

/** Whether pressing "skip" is meaningful for this activity. */
export function canSkipOperation(activity: RepoActivity) {
  return activity !== "normal" && ACTIVITY_COMMANDS[activity].skip !== undefined;
}

/**
 * Drop the commit the operation is paused on and continue with the rest.
 * The only way out when a commit goes empty mid-rebase (continue refuses,
 * abort throws the whole rebase away). GIT_EDITOR=true for the same reason
 * as continueOperation: replaying the REMAINING commits can prompt for a
 * message (squash todos), and the TUI can't show an editor.
 */
export function skipOperation(root: string, activity: RepoActivity) {
  const args = activity === "normal" ? undefined : ACTIVITY_COMMANDS[activity].skip;
  if (!args) {
    return Promise.resolve(null);
  }
  return enqueue(() => runGit(args, { cwd: root, env: { GIT_EDITOR: "true" } }));
}

/** One commit's full message (reword prefill, amend prefill via HEAD). */
export async function commitMessage(root: string, ref: string) {
  try {
    const result = await runGit(["log", "-1", "--format=%B", ...revArgs(ref)], { cwd: root });
    return result.stdout.trimEnd();
  } catch (error) {
    // Exit 128 = the ref doesn't exist (unborn HEAD): an empty prefill is the
    // honest value. Anything else must throw — a silently blank prefill on a
    // transient failure invites the user to overwrite the real message.
    if (error instanceof GitError && error.exitCode === 128) {
      return "";
    }
    throw error;
  }
}

// ── reflog undo ───────────────────────────────────────────────────────────────

/** The env that makes an undo/redo tag ITSELF in the reflog, so the counter
 *  walk (core/reflog.ts) can skip already-undone actions. */
function undoEnv(tag: "undo" | "redo") {
  return { GIT_REFLOG_ACTION: tag === "undo" ? UNDO_REFLOG_ACTION : REDO_REFLOG_ACTION };
}

/** Undo/redo a checkout: check the other end of the reflog entry out again.
 *  `ref` is whatever the reflog named — a branch or a bare sha (detaches). */
export function undoCheckout(root: string, ref: string, tag: "undo" | "redo") {
  return enqueue(() => runGit(["checkout", ref], { cwd: root, env: undoEnv(tag) }));
}

/** Undo a commit/reset/pull: soft reset — the changes return to the index,
 *  nothing is lost. */
export function undoSoftReset(root: string, sha: string, tag: "undo" | "redo") {
  return enqueue(() => runGit(["reset", "--soft", sha], { cwd: root, env: undoEnv(tag) }));
}

/** The current `refs/stash` sha, or "" when the stash reflog is empty — the
 *  before/after value the autostash dance compares to prove a push made a
 *  stash. */
async function refsStashTip(root: string): Promise<string> {
  return (
    await runGit(["rev-parse", "-q", "--verify", "refs/stash"], {
      cwd: root,
      acceptExitCodes: [0, 1],
    })
  ).stdout.trim();
}

/**
 * Whether the tree is dirty in a way `stash push` will actually carry.
 * --ignore-submodules=all mirrors lazygit's IsWorkingTreeDirtyExceptSubmodules:
 * a submodule pointer looks dirty but `stash push` DECLINES it (exit 0, no
 * stash), so counting it would make the caller pop a stash it never created.
 * --untracked-files=no matches `stash push` without -u (untracked files survive
 * a hard reset untouched, so they need no stashing).
 */
async function isDirtyIgnoringSubmodules(root: string): Promise<boolean> {
  return (
    (
      await runGit(["status", "--porcelain", "--untracked-files=no", "--ignore-submodules=all"], {
        cwd: root,
      })
    ).stdout.trim() !== ""
  );
}

/**
 * Run `operation` with the dirty tree autostashed around it and restored
 * afterwards (lazygit's hardResetWithAutoStash shape), shared by undoHardReset
 * and moveCommitsToNewBranchStacked so every autostash-wrapped write behaves
 * identically. The CALLER must already be inside one enqueue slot — nothing may
 * interleave between the push and the pop, or the pop would strand.
 *
 * The pop fires ONLY when the push verifiably CREATED a stash (refs/stash
 * compared before/after, never inferred): a declined push — a dirty submodule
 * pointer, an intent-to-add entry, both exit 0 with no stash — would otherwise
 * be followed by a pop that destroys the user's UNRELATED top stash.
 *
 * `onDeclined` returns the message thrown when git refuses to stash (it may
 * first clean up caller state — e.g. delete a branch created before the wrap);
 * `onPopConflict` returns the message thrown when the restore conflicts after
 * the operation already LANDED (stash kept, UU markers left).
 */
async function withAutostash(
  root: string,
  label: string,
  operation: () => Promise<unknown>,
  hooks: {
    onDeclined: (gitFirstLine: string) => string | Promise<string>;
    onPopConflict: () => string;
  },
): Promise<void> {
  let stashed = false;
  if (await isDirtyIgnoringSubmodules(root)) {
    const before = await refsStashTip(root);
    try {
      await runGit(["stash", "push", "-m", label], { cwd: root });
    } catch (error) {
      // e.g. an intent-to-add entry ("Entry not uptodate. Cannot merge."): git
      // refuses to stash and the tree is untouched — refuse the whole operation
      // with guidance instead of git's cryptic line.
      const first =
        error instanceof GitError ? (error.message.split("\n")[0] ?? "") : String(error);
      throw new Error(await hooks.onDeclined(first));
    }
    stashed = (await refsStashTip(root)) !== before;
  }
  await operation();
  if (stashed) {
    try {
      await runGit(["stash", "pop", "-q"], { cwd: root });
    } catch {
      throw new Error(hooks.onPopConflict());
    }
  }
}

/**
 * Undo/redo a rebase: hard reset, autostashing dirty TRACKED files around it
 * (lazygit's hardResetWithAutoStash — see withAutostash for the safeguards).
 * One queue slot end to end, so nothing interleaves between the stash and the
 * reset that would strand it. A conflicting pop throws with the stash KEPT.
 */
export function undoHardReset(root: string, sha: string, tag: "undo" | "redo") {
  return enqueue(() =>
    withAutostash(
      root,
      `stage ${tag} autostash`,
      // undoEnv tags the reset in the reflog so the undo counter can skip it —
      // this env must stay on the reset command exactly as before the factoring.
      () => runGit(["reset", "--hard", sha], { cwd: root, env: undoEnv(tag) }),
      {
        onDeclined: (first) => `cannot autostash the dirty tree (${first}) — stash or commit first`,
        // The reset LANDED; only the restore conflicted (the dirty edit
        // overlapped what the undo rewrote). Git keeps the stash and leaves UU
        // markers — say both, never a bare exit-code message.
        onPopConflict: () =>
          `${tag} done, but restoring your uncommitted changes conflicted — resolve the UU files (original kept in stash)`,
      },
    ),
  );
}

// ── move commits to a new branch (the "committed to the wrong branch" rescue) ──

/** Enough about a completed move for a notice: how many commits landed, and the
 *  branch names on either end. */
export interface MoveCommitsResult {
  movedCount: number;
  oldBranch: string;
  newBranch: string;
}

/** The checked-out branch's short name; throws on a detached HEAD (no branch to
 *  rescue commits off of). */
async function currentBranchName(root: string): Promise<string> {
  const result = await runGit(["symbolic-ref", "-q", "--short", "HEAD"], {
    cwd: root,
    acceptExitCodes: [0, 1], // 1 = detached HEAD (no branch symref)
  });
  const name = result.stdout.trim();
  if (result.exitCode !== 0 || name === "") {
    throw new Error("HEAD is detached — check out a branch first");
  }
  return name;
}

/** The current branch's upstream as a fully-qualified ref plus its sha; throws
 *  cleanly when no upstream is configured. */
async function resolveUpstream(root: string): Promise<{ ref: string; sha: string }> {
  const symbolic = await runGit(["rev-parse", "--symbolic-full-name", "@{u}"], {
    cwd: root,
    acceptExitCodes: [0, 128], // 128 = no upstream configured for this branch
  });
  const ref = symbolic.stdout.trim();
  if (symbolic.exitCode !== 0 || ref === "") {
    throw new Error("no upstream — this branch has nothing pushed to move against");
  }
  const sha = (await runGitText(["rev-parse", ref], { cwd: root })).trim();
  return { ref, sha };
}

function pluralCommits(count: number): string {
  return `${count} commit${count === 1 ? "" : "s"}`;
}

/**
 * Stacked "move to new branch" (lazygit's N, keep-on-base variant): the
 * unpushed commits (`@{u}..HEAD`) become a new branch while the current branch
 * rewinds to its upstream. One enqueue slot end to end — nothing may interleave
 * between the autostash push and pop.
 */
export function moveCommitsToNewBranchStacked(
  root: string,
  newName: string,
): Promise<MoveCommitsResult> {
  return enqueue(async () => {
    const oldBranch = await currentBranchName(root);
    const upstream = await resolveUpstream(root);
    const movedCount = Number(
      (await runGitText(["rev-list", "--count", `${upstream.sha}..HEAD`], { cwd: root })).trim(),
    );
    // Create the new branch at HEAD BEFORE anything destructive: the unpushed
    // commits are reachable by name before the hard reset discards them from the
    // old branch, so a crash between the two can never lose work.
    await runGit(["branch", newName, "HEAD"], { cwd: root });
    await withAutostash(
      root,
      "stage move autostash",
      async () => {
        await runGit(["reset", "--hard", upstream.sha], { cwd: root });
        await runGit(["checkout", newName], { cwd: root });
      },
      {
        onDeclined: async (first) => {
          // The autostash was refused, so nothing destructive ran — undo the
          // branch we created up front so no half-state remains.
          await runGit(["branch", "-D", newName], { cwd: root });
          return `cannot autostash the dirty tree (${first}) — stash or commit first`;
        },
        onPopConflict: () =>
          `moved ${pluralCommits(movedCount)} to ${newName}, but restoring your uncommitted changes conflicted — resolve the UU files (original kept in stash)`,
      },
    );
    return { movedCount, oldBranch, newBranch: newName };
  });
}

/**
 * Off-base "move to new branch" (lazygit's N, rebase-onto-base variant): replay
 * the unpushed commits onto `baseRef` as a new branch, then reset the old branch
 * to its upstream. One enqueue slot end to end.
 *
 * SAFETY ORDERING (deliberately unlike lazygit): the old branch is reset ONLY
 * after the replay fully succeeds. A conflicting cherry-pick therefore rolls
 * back to the exact starting state instead of leaving the old branch already
 * rewound with a half-replayed sibling.
 */
export function moveCommitsToNewBranchOffBase(
  root: string,
  newName: string,
  baseRef: string,
): Promise<MoveCommitsResult> {
  return enqueue(async () => {
    const oldBranch = await currentBranchName(root);
    const headSha = (await runGitText(["rev-parse", "HEAD"], { cwd: root })).trim();
    const upstream = await resolveUpstream(root);
    const range = `${upstream.sha}..${headSha}`;
    const movedCount = Number(
      (await runGitText(["rev-list", "--count", range], { cwd: root })).trim(),
    );
    if (movedCount === 0) {
      throw new Error("no unpushed commits to move");
    }
    // cherry-pick cannot replay a merge commit without being told which parent
    // to follow, and there is no sane default here — refuse and point at the
    // stacked variant, which moves merges intact.
    const mergeCount = Number(
      (await runGitText(["rev-list", "--merges", "--count", range], { cwd: root })).trim(),
    );
    if (mergeCount > 0) {
      throw new Error(
        "unpushed range contains a merge commit — cherry-pick can't replay it; use the stacked variant",
      );
    }
    // A taken name must fail BEFORE the autostash: `checkout -b` rejecting
    // after the stash push would strand the user's changes in a stash nothing
    // ever pops.
    const nameTaken = await runGit(["show-ref", "--verify", "--quiet", `refs/heads/${newName}`], {
      cwd: root,
      acceptExitCodes: [0, 1],
    });
    if (nameTaken.exitCode === 0) {
      throw new Error(`branch ${newName} already exists`);
    }

    // Autostash a dirty tree — same proven shape as withAutostash, but managed
    // inline: the conflict path below must roll back AND pop the stash as one
    // restore, which the shared wrapper (pop only after the operation succeeds)
    // cannot express.
    let stashed = false;
    if (await isDirtyIgnoringSubmodules(root)) {
      const before = await refsStashTip(root);
      try {
        await runGit(["stash", "push", "-m", "stage move autostash"], { cwd: root });
      } catch (error) {
        const first = error instanceof GitError ? error.message.split("\n")[0] : String(error);
        throw new Error(`cannot autostash the dirty tree (${first}) — stash or commit first`);
      }
      stashed = (await refsStashTip(root)) !== before;
    }

    // --no-track: when baseRef is a remote branch (origin/main), the default
    // autoSetupMerge would silently make origin/main this rescue branch's push
    // target — it must inherit no upstream from the base it forks off.
    //
    // The name-collision check above is not the only way this checkout fails:
    // an untracked worktree file colliding with one tracked in baseRef aborts
    // it too, AFTER the autostash. `checkout -b` that fails a precondition
    // never switches branches, so we are still on the old branch on its
    // original commit — pop the stash back before surfacing the failure, or
    // the user's uncommitted work is stranded in a stash nothing ever pops.
    try {
      await runGit(["checkout", "--no-track", "-b", newName, baseRef], { cwd: root });
    } catch (error) {
      const first =
        error instanceof GitError ? (error.message.split("\n")[0] ?? "") : String(error);
      if (stashed) {
        try {
          await runGit(["stash", "pop", "-q"], { cwd: root });
        } catch {
          throw new Error(
            `cannot create ${newName} (${first}), and restoring your uncommitted changes failed — they remain in a stash; inspect the repo`,
          );
        }
      }
      throw new Error(`cannot create ${newName} (${first})`);
    }

    let replayed = false;
    try {
      await runGit(["cherry-pick", range], { cwd: root });
      replayed = true;
    } catch {
      // The replay conflicted; fall through to the rollback below.
    }

    if (!replayed) {
      // FULL ROLLBACK to the exact starting state. Detect an in-progress
      // cherry-pick from its marker file, never stderr (a mid-range conflict
      // leaves CHERRY_PICK_HEAD; an empty/redundant pick may not).
      const gitDir = (await runGitText(["rev-parse", "--absolute-git-dir"], { cwd: root })).trim();
      let restored = true;
      let detail = "";
      try {
        if (readRepoActivity(gitDir) === "cherry-picking") {
          await runGit(["cherry-pick", "--abort"], { cwd: root });
        }
        await runGit(["checkout", oldBranch], { cwd: root });
        await runGit(["branch", "-D", newName], { cwd: root });
      } catch (error) {
        restored = false;
        detail = error instanceof GitError ? (error.message.split("\n")[0] ?? "") : String(error);
      }
      // The tree is back on the old branch's original commit, so the stash pops
      // cleanly onto the exact state it was taken from.
      if (restored && stashed) {
        try {
          await runGit(["stash", "pop", "-q"], { cwd: root });
        } catch {
          restored = false;
          detail = "the stash would not reapply";
        }
      }
      if (!restored) {
        throw new Error(
          `replaying onto ${baseRef} conflicted, and the rollback left state behind (${detail})` +
            `${stashed ? " — your uncommitted changes may remain in a stash" : ""}; inspect the repo`,
        );
      }
      throw new Error(
        `replaying onto ${baseRef} conflicted — everything restored; use the stacked variant instead`,
      );
    }

    // Replay succeeded: only NOW is the old branch safe to rewind (it was never
    // touched while the cherry-pick could still fail). -f moves its ref without
    // checking it out — HEAD stays on the new branch.
    await runGit(["branch", "-f", oldBranch, upstream.sha], { cwd: root });
    if (stashed) {
      try {
        await runGit(["stash", "pop", "-q"], { cwd: root });
      } catch {
        throw new Error(
          `moved ${pluralCommits(movedCount)} onto ${baseRef}, but restoring your uncommitted changes conflicted — resolve the UU files (original kept in stash)`,
        );
      }
    }
    return { movedCount, oldBranch, newBranch: newName };
  });
}

// ── remotes ───────────────────────────────────────────────────────────────────

export function fetchAll(root: string) {
  return enqueue(() => runGit(["fetch", "--all", "--prune"], { cwd: root }));
}

/**
 * The background auto-fetch tick. DELIBERATELY NOT enqueued — the second
 * documented exception to the queue invariant (runCustomShellCommand is the
 * first): fetch never touches the index (refs only, which git locks per-ref
 * itself), so it cannot cause the index.lock races the queue exists to
 * prevent — while a stalled network INSIDE the queue would freeze every
 * write (staging, commits) until the TCP timeout, on every tick. The drain
 * is best-effort politeness (writes queued BEFORE the tick finish first);
 * safety does not rest on it — a write landing mid-fetch worst-cases as a
 * quiet per-ref lock error, retried next tick.
 *
 * --no-write-fetch-head is lazygit's flag (a concurrent pull must not trip
 * over the background fetch's FETCH_HEAD). No --prune: pruning stays a
 * deliberate USER gesture (our fetchAll) — lazygit itself never prunes on
 * either fetch, so this is stage's own split, not a lazygit one.
 *
 * Exit 1 is accepted: `fetch --all` keeps going past a failing remote and
 * exits 1 if ANY failed, so a dead remote must not make the tick discard the
 * refs the live remotes DID update.
 *
 * The env blocks interactive prompts — a background command must never wait
 * for credentials (lazygit's FailOnCredentialRequest, done as env instead of
 * its PTY sniffing): GIT_TERMINAL_PROMPT=0 fails HTTPS auth fast, and
 * SSH_ASKPASS_REQUIRE=force routes ssh passphrase/host-key prompts into a
 * failing askpass instead of /dev/tty — which ssh reads DIRECTLY (not stdin),
 * so without this a passphrase-protected key would hijack the TUI's terminal
 * on every tick. Known residual (lazygit shares it): a GUI credential helper
 * the user configured (git-credential-manager, an askpass dialog) is invoked
 * regardless and can still pop; ancient openssh (<8.4) ignores the REQUIRE
 * knob and may still try the tty. Accepted.
 */
export async function fetchBackground(root: string) {
  await drainMutations();
  return runGit(["fetch", "--all", "--no-write-fetch-head"], {
    cwd: root,
    acceptExitCodes: [0, 1],
    env: {
      GIT_TERMINAL_PROMPT: "0",
      SSH_ASKPASS: "false",
      SSH_ASKPASS_REQUIRE: "force",
    },
  });
}

/**
 * Add a remote. `--` lets git accept the arguments verbatim — but git (2.50)
 * then swallows a LEADING-DASH name too, which would wedge every later
 * `fetch <name>` / `push <name>` (argv would read it as a flag), so that one
 * shape is refused here rather than deferred to a confusing failure later.
 */
export function addRemote(root: string, name: string, url: string) {
  if (name.startsWith("-")) {
    return Promise.reject(new Error(`invalid remote name "${name}"`));
  }
  return enqueue(() => runGit(["remote", "add", "--", name, url], { cwd: root }));
}

// Every consumer below passes the remote name behind `--`: our own addRemote
// refuses leading-dash names, but git itself accepts them (`remote add -- -x`
// works on 2.50), so a remote created by another tool must stay manageable
// here rather than parse as a flag. All five subcommands, fetch, and push
// accept the separator (verified against a literal "-x" remote).

export function removeRemote(root: string, name: string) {
  return enqueue(() => runGit(["remote", "remove", "--", name], { cwd: root }));
}

export function renameRemote(root: string, oldName: string, newName: string) {
  if (newName.startsWith("-")) {
    return Promise.reject(new Error(`invalid remote name "${newName}"`));
  }
  return enqueue(() => runGit(["remote", "rename", "--", oldName, newName], { cwd: root }));
}

/** Replace the remote's (fetch) URL. */
export function setRemoteUrl(root: string, name: string, url: string) {
  return enqueue(() => runGit(["remote", "set-url", "--", name, url], { cwd: root }));
}

/** Fetch one remote, pruning refs deleted on it (fetchAll's flags, scoped). */
export function fetchRemote(root: string, name: string) {
  return enqueue(() => runGit(["fetch", "--prune", "--", name], { cwd: root }));
}

/** The unambiguous ref for a remote branch — `git checkout origin/x` would
 *  prefer a LOCAL branch literally named "origin/x" (same correctness rule as
 *  checkoutTag/pushTag). */
function remoteBranchRef(remote: string, branch: string) {
  return `refs/remotes/${remote}/${branch}`;
}

/**
 * Create a local branch off a remote one and check it out. `--track` is
 * explicit: the default only auto-tracks under branch.autoSetupMerge's stock
 * value, and a config that turned it off would silently produce a branch
 * `push`/`pull` can't work with.
 */
export function checkoutTrackingBranch(root: string, name: string, remote: string, branch: string) {
  return enqueue(() =>
    runGit(["checkout", "-b", name, "--track", remoteBranchRef(remote, branch)], { cwd: root }),
  );
}

/** Check out a commit, detaching HEAD (lazygit's commits-panel space). */
export function checkoutCommitDetached(root: string, sha: string) {
  return enqueue(() => runGit(["checkout", "--detach", sha], { cwd: root }));
}

/** Check out the remote branch itself, detaching HEAD. */
export function checkoutRemoteDetached(root: string, remote: string, branch: string) {
  return enqueue(() =>
    runGit(["checkout", "--detach", remoteBranchRef(remote, branch)], { cwd: root }),
  );
}

/** Delete a branch ON the remote. Fully qualified, lazygit's form: a bare name
 *  in a delete refspec could ambiguously match a tag of the same name. */
export function deleteRemoteBranch(root: string, remote: string, branch: string) {
  return enqueue(() =>
    runGit(["push", "--porcelain", "--delete", "--", remote, `refs/heads/${branch}`], {
      cwd: root,
    }),
  );
}

/** Delete a tag ON the remote (the local tag stays). */
export function deleteRemoteTag(root: string, remote: string, name: string) {
  return enqueue(() =>
    runGit(["push", "--porcelain", "--delete", "--", remote, `refs/tags/${name}`], { cwd: root }),
  );
}

// "auto" adds no flag so git's own pull.rebase/pull.ff config decides —
// modern lazygit's stance (it removed git.pull.mode for this).
const PULL_MODE_ARGS: Record<PullMode, string[]> = {
  auto: [],
  merge: ["--no-rebase"],
  rebase: ["--rebase"],
  "ff-only": ["--ff-only"],
};

export function pull(root: string, mode: PullMode = "auto") {
  return enqueue(() =>
    runGit(["pull", "--no-edit", ...PULL_MODE_ARGS[mode]], {
      cwd: root,
      // A user with pull.rebase=interactive would otherwise hang the TUI on a
      // todo-list editor it can't show (lazygit ships the same guard).
      env: { GIT_SEQUENCE_EDITOR: ":" },
    }),
  );
}

/**
 * Fast-forward a branch WITHOUT checking it out (lazygit's branches-panel f):
 * fetch the upstream straight into the local ref. Inherently safe — `git
 * fetch` REFUSES a non-fast-forward local ref update, so a diverged branch
 * errors instead of losing commits. The CHECKED-OUT branch can't be updated
 * that way (fetch refuses to move HEAD's ref); it degrades to pull --ff-only.
 * lazygit's same split, keyed on isHead where it keys on "checked out in ANY
 * worktree" — we have no linked-worktree model, so a branch checked out in
 * another worktree gets git's honest refusal instead of a pull there.
 */
export function fastForwardBranch(
  root: string,
  branch: { name: string; isHead: boolean },
  remote: string,
  remoteBranch: string,
) {
  if (branch.isHead) {
    return enqueue(() => runGit(["pull", "--ff-only", "--no-edit"], { cwd: root }));
  }
  return enqueue(() =>
    runGit(
      ["fetch", "--no-write-fetch-head", "--", remote, `refs/heads/${remoteBranch}:${branch.name}`],
      { cwd: root },
    ),
  );
}

/**
 * A branch with no upstream has no default destination — `publish` names it,
 * `publishByConfig` hands that job to git's own `push.default`.
 *
 * Only `upstream` carries a lease: on a first publish there is no tracking ref
 * to lease against and git refuses with "stale info" whatever the remote holds
 * (lazygit's split, sync_controller.go).
 */
export type PushOptions =
  | {
      mode: "upstream";
      remote: string;
      remoteBranch: string;
      force?: boolean;
      forceWithLease?: boolean;
    }
  | { mode: "publish"; remote: string; remoteBranch?: string; force?: boolean }
  | { mode: "publishByConfig"; force?: boolean };

export function push(root: string, branch: string, options: PushOptions) {
  // --porcelain: machine-readable per-ref status on stdout; rejections are
  // detectable without pattern-matching localized stderr prose.
  const args = ["push", "--porcelain"];
  if (options.force) {
    args.push("--force");
  }
  if (options.mode === "upstream" && options.forceWithLease) {
    args.push("--force-with-lease");
  }
  if (options.mode !== "upstream") {
    args.push("--set-upstream");
  }
  if (options.mode !== "publishByConfig") {
    // `--`: the remote is a NAME, and git accepts one with a leading dash
    // (`remote add -- -x`), which would otherwise parse as an option here.
    // The source side is fully qualified for the same reason pushTag is: a bare
    // name that is BOTH a branch and a tag is "src refspec matches more than
    // one" and the branch cannot be published at all.
    //
    // `upstream` names its destination too rather than leaving it to
    // push.default: a branch tracking a DIFFERENTLY named remote branch is
    // refused outright under `simple`, and under `current` a bare push creates
    // a second remote branch named after the local one while the tracked branch
    // silently stops receiving anything.
    args.push("--", options.remote, `refs/heads/${branch}:${options.remoteBranch ?? branch}`);
  }
  return enqueue(() => runGit(args, { cwd: root }));
}

/** git's `push.default=current` publishes an upstream-less branch to a
 *  same-named remote branch with no destination named (lazygit's
 *  GetPushToCurrent). */
export async function pushesToCurrentByDefault(root: string) {
  const result = await runGit(["config", "--get", "push.default"], {
    cwd: root,
    acceptExitCodes: [0, 1], // 1 = unset everywhere
  });
  return result.exitCode === 0 && result.stdout.trim() === "current";
}

/**
 * Whether a failed push was a non-fast-forward rejection. `push --porcelain`
 * marks rejected refs with a leading "!" — stable plumbing, locale-independent.
 */
export function isPushRejection(error: unknown) {
  return error instanceof GitError && error.stdout.split("\n").some((line) => line.startsWith("!"));
}

/**
 * Whether a rejection is one FORCE can actually resolve. porcelain spells the
 * reason in parentheses on the `!` line: "fetch first" and "non-fast-forward"
 * mean our history is behind, which force overwrites — while "pre-receive hook
 * declined", "remote rejected" and the like are refusals no force changes.
 * Measured: a hook decline emits a `!` line and NEVER the "Updates were
 * rejected" prose lazygit matches on, so it would otherwise reach the same
 * offer.
 */
export function isForceableRejection(error: unknown) {
  if (!(error instanceof GitError)) {
    return false;
  }
  return error.stdout
    .split("\n")
    .filter((line) => line.startsWith("!"))
    .some((line) => line.includes("(fetch first)") || line.includes("(non-fast-forward)"));
}

/**
 * Whether the branch is fully contained in HEAD, via `merge-base --is-ancestor`
 * exit codes — the locale-independent way to decide if deleting needs force.
 */
export async function isBranchMerged(root: string, name: string) {
  try {
    const result = await runGit(["merge-base", "--is-ancestor", name, "HEAD"], {
      cwd: root,
      acceptExitCodes: [0, 1],
    });
    return result.exitCode === 0;
  } catch {
    // Unborn HEAD (orphan branch) exits 128; "unknown" safely means "ask about
    // force" rather than crashing the caller.
    return false;
  }
}

// ── author editing ────────────────────────────────────────────────────────────

/** Rewrite author metadata across a commit span (core/author.ts choreography,
 *  serialized here like every other history rewrite). */
export function rewriteAuthors(
  root: string,
  span: ReadonlyArray<{ sha: string; isHead: boolean }>,
  change: AuthorChange,
) {
  return enqueue(() => runRewriteAuthors(root, span, change));
}

// ── worktrees ─────────────────────────────────────────────────────────────────

/**
 * `git worktree add`, lazygit's three shapes (worktree.go New): detach, new
 * branch (-b), or plain checkout of the base. `--` before the path so a
 * dash-leading target can't read as a flag.
 */
export function addWorktree(
  root: string,
  target: string,
  base: string,
  options: { branch?: string; detach?: boolean } = {},
) {
  return enqueue(() =>
    runGit(
      [
        "worktree",
        "add",
        ...(options.detach ? ["--detach"] : []),
        ...(options.branch !== undefined ? ["-b", options.branch] : []),
        "--",
        target,
        base,
      ],
      { cwd: root },
    ),
  );
}

/**
 * Remove a worktree. Force covers modified/untracked content AND populated
 * submodules (probed: all three refuse without it); a pathMissing worktree
 * removes cleanly without force — plain remove just deregisters it — so
 * force is passed only when a blocker was actually detected.
 */
export function removeWorktree(root: string, target: string, options: { force?: boolean } = {}) {
  return enqueue(() =>
    runGit(["worktree", "remove", ...(options.force ? ["-f"] : []), "--", target], { cwd: root }),
  );
}

// ── submodules ──────────────────────────────────────────────────────────────

/** `git submodule update --init -- <path>`: clone + checkout the recorded sha. */
export function updateSubmodule(root: string, subPath: string) {
  return enqueue(() => runGit(["submodule", "update", "--init", "--", subPath], { cwd: root }));
}

/** `git submodule init -- <path>`: register the URL into .git/config only. */
export function initSubmodule(root: string, subPath: string) {
  return enqueue(() => runGit(["submodule", "init", "--", subPath], { cwd: root }));
}

/**
 * Remove a submodule: deinit + `git rm` (which also drops the `.gitmodules`
 * section). `.git/modules/<name>` survives by git's design (unpushed submodule
 * commits stay recoverable, re-add is instant) unless deleteGitDir is set.
 *
 * Directionality is chosen by PROBING the index, never by sniffing deinit's
 * stderr (the exit-codes-not-prose rule): a staged gitlink means the normal
 * deinit+rm; its absence is lazygit's already-deinitialized edge, where deinit
 * would fail "did not match any file(s)" — there we drop the config sections
 * directly (128 = section already gone, accepted).
 */
export function removeSubmodule(
  root: string,
  { path: subPath, name, deleteGitDir }: { path: string; name: string; deleteGitDir: boolean },
) {
  return enqueue(async () => {
    const staged = await runGitText(["ls-files", "--stage", "-z", "--", subPath], { cwd: root });
    const hasGitlink = staged.split("\0").some((entry) => entry.startsWith("160000 "));
    if (hasGitlink) {
      await runGit(["submodule", "deinit", "--force", "--", subPath], { cwd: root });
      await runGit(["rm", "--force", "-r", "--", subPath], { cwd: root });
    } else {
      await runGit(["config", "--file", ".gitmodules", "--remove-section", `submodule.${name}`], {
        cwd: root,
        acceptExitCodes: [0, 128],
      });
      await runGit(["config", "--remove-section", `submodule.${name}`], {
        cwd: root,
        acceptExitCodes: [0, 128],
      });
    }
    if (deleteGitDir) {
      // Resolve the module git dir HONESTLY — worktrees carry a gitfile, so
      // never hardcode `.git/`: the common dir plus /modules/<name>. Delete
      // only when the resolved path stays inside `modules/` itself — a name
      // like `../objects` or `../config` normalizes to a SIBLING of modules/
      // that still lives under the common dir, so guarding on absCommon alone
      // would happily delete the object store or config. force tolerates an
      // already-absent dir.
      const commonDir = (await runGitText(["rev-parse", "--git-common-dir"], { cwd: root })).trim();
      const absCommon = path.resolve(root, commonDir);
      const modulesRoot = path.join(absCommon, "modules");
      const moduleDir = path.join(modulesRoot, name);
      if (moduleDir.startsWith(modulesRoot + path.sep)) {
        await fs.rm(moduleDir, { recursive: true, force: true });
      }
    }
  });
}

/** `git submodule add --force --name <name> -- <url> <path>`. */
export function addSubmodule(
  root: string,
  { name, path: subPath, url }: { name: string; path: string; url: string },
) {
  return enqueue(() =>
    runGit(["submodule", "add", "--force", "--name", name, "--", url, subPath], { cwd: root }),
  );
}

/** Rewrite a submodule's URL in `.gitmodules`, then sync it into .git/config. */
export function setSubmoduleUrl(
  root: string,
  { name, path: subPath, url }: { name: string; path: string; url: string },
) {
  return enqueue(async () => {
    await runGit(["config", "--file", ".gitmodules", `submodule.${name}.url`, url], { cwd: root });
    await runGit(["submodule", "sync", "--", subPath], { cwd: root });
  });
}

/** `git submodule init` (all): register every submodule's URL. */
export function bulkInitSubmodules(root: string) {
  return enqueue(() => runGit(["submodule", "init"], { cwd: root }));
}

/** `git submodule update` (all): checkout each recorded sha. */
export function bulkUpdateSubmodules(root: string) {
  return enqueue(() => runGit(["submodule", "update"], { cwd: root }));
}

/** `git submodule update --init --recursive` (all): the full recursive sync. */
export function bulkUpdateRecursiveSubmodules(root: string) {
  return enqueue(() => runGit(["submodule", "update", "--init", "--recursive"], { cwd: root }));
}

/** `git submodule deinit --all --force`: unregister every submodule. */
export function bulkDeinitSubmodules(root: string) {
  return enqueue(() => runGit(["submodule", "deinit", "--all", "--force"], { cwd: root }));
}

// ── stash ─────────────────────────────────────────────────────────────────────

/** Stash all changes including untracked files, with an optional message. */
export function stashPush(root: string, message: string) {
  const args = ["stash", "push", "--include-untracked"];
  if (message.trim()) {
    args.push("-m", message.trim());
  }
  return enqueue(() => runGit(args, { cwd: root }));
}

/** The S menu's variants (lazygit's stash options). lazygit uses these same
 *  native flags for all four (its only hand-rolled dance is the git <2.35
 *  --staged fallback, plus its 5th "unstaged-only" variant — a commit/stash/
 *  reset dance we deliberately DON'T ship; recorded in TODO.md). */
export type StashMode = "all" | "includeUntracked" | "keepIndex" | "staged";

const STASH_MODE_ARGS: Record<StashMode, string[]> = {
  all: [],
  includeUntracked: ["--include-untracked"],
  // Staged copies are still IN the stash (git's semantics); the index just
  // also keeps them — the menu label says so.
  keepIndex: ["--keep-index"],
  staged: ["--staged"],
};

export function stashPushMode(root: string, message: string, mode: StashMode) {
  const args = ["stash", "push", ...STASH_MODE_ARGS[mode]];
  if (message.trim()) {
    args.push("-m", message.trim());
  }
  return enqueue(async () => {
    if (mode === "staged") {
      // A PARTIALLY staged file (MM/AM — exactly what our hunk staging makes)
      // breaks `--staged`: git exits 1 with "cannot remove worktree changes"
      // yet MINTS the stash anyway, so the error invites a retry that orphans
      // a second copy. Refuse up front with the way out instead.
      const status = await runGit(["status", "--porcelain", "--untracked-files=no"], {
        cwd: root,
      });
      // Index staged-ish AND worktree modified/deleted on the same path.
      // Deliberately excludes unmerged combos (UU/AA/…): stash refuses those
      // itself, and "partially staged" would be the wrong message for them.
      const partial = status.stdout.split("\n").some((line) => /^[MARC][MD]/.test(line));
      if (partial) {
        throw new Error(
          "a file is partially staged — git cannot stash just its staged half; stash all, or unstage first",
        );
      }
    }
    return runGit(args, { cwd: root });
  });
}

export function stashApply(root: string, ref: string) {
  return enqueue(() => runGit(["stash", "apply", "-q", ref], { cwd: root }));
}

export function stashPop(root: string, ref: string) {
  return enqueue(() => runGit(["stash", "pop", "-q", ref], { cwd: root }));
}

export function stashDrop(root: string, ref: string) {
  return enqueue(() => runGit(["stash", "drop", "-q", ref], { cwd: root }));
}

/**
 * Rename a stash. git has no such command: the entry is dropped and re-`store`d
 * under the new message. Two visible consequences, both lazygit's too, that the
 * caller must own: the entry lands at stash@{0} (store pushes onto the reflog),
 * and `store -m` writes the message VERBATIM, so the "On <branch>:" prefix
 * `stash push` generates is gone.
 *
 * DROP THEN STORE, lazygit's order, and the order is forced: `stash store` is a
 * NO-OP when refs/stash already points at that commit (update-ref writes no
 * reflog entry for an unchanged value), so storing first silently fails to
 * rename stash@{0} — the cursor's default row. Probed, not assumed.
 *
 * The window between the two steps is why this holds ONE queue slot: mid-dance
 * the stash exists only as a dangling commit. A store that fails is caught and
 * retried under the ORIGINAL message, so the work is recoverable from the list
 * rather than from `fsck`.
 *
 * The entry is identified by HASH, never by its positional ref or its summary:
 * an external `git stash` renumbers every selector, and two no-message stashes
 * on one base share a summary exactly.
 */
export function renameStash(root: string, entry: StashEntry, message: string) {
  const trimmed = message.trim();
  if (!/^stash@\{\d+\}$/.test(entry.ref)) {
    return Promise.reject(new Error("unrecognized stash ref"));
  }
  if (trimmed === "") {
    return Promise.reject(new Error("a stash message cannot be empty"));
  }
  return enqueue(async () => {
    const current = await runGit(["rev-parse", entry.ref], {
      cwd: root,
      acceptExitCodes: [0, 128], // 128 = the selector no longer resolves
    });
    if (current.exitCode !== 0 || current.stdout.trim() !== entry.hash) {
      throw new Error("stash list changed underneath the selection — reselect and retry");
    }
    await runGit(["stash", "drop", "-q", entry.ref], { cwd: root });
    try {
      await runGit(["stash", "store", "-m", trimmed, entry.hash], { cwd: root });
    } catch (error) {
      // Put it back under its old message rather than leave the work reachable
      // only as a dangling commit.
      await runGit(["stash", "store", "-m", entry.summary, entry.hash], { cwd: root }).catch(
        () => undefined,
      );
      throw error;
    }
  });
}

/**
 * Drop several stash entries in one queue slot. DESCENDING index order is
 * load-bearing: dropping stash@{0} renumbers every higher entry, so an
 * ascending pass would delete the wrong stashes after the first.
 *
 * stash@{n} refs are POSITIONAL — an external `git stash` while the confirm
 * modal sat open renumbers everything, and the captured refs would silently
 * delete DIFFERENT stashes. So each entry carries the summary it was selected
 * as, and the whole batch aborts (before dropping anything) unless every ref
 * still lists that summary. The check runs inside the queue slot, so internal
 * writes can't slip between it and the drops.
 */
export function stashDropMany(
  root: string,
  entries: ReadonlyArray<{ ref: string; summary: string }>,
) {
  const index = (ref: string) => Number(/^stash@\{(\d+)\}$/.exec(ref)?.[1] ?? Number.NaN);
  if (entries.some((entry) => Number.isNaN(index(entry.ref)))) {
    return Promise.reject(new Error("unrecognized stash ref"));
  }
  const ordered = [...entries].sort((a, b) => index(b.ref) - index(a.ref));
  return enqueue(async () => {
    // %gd = the stash@{n} selector, %gs = the subject the panel showed.
    const raw = await runGitText(["stash", "list", "--format=%gd%x00%gs"], { cwd: root });
    const current = new Map(
      raw
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [ref = "", ...subject] = line.split("\0");
          return [ref, subject.join("\0")] as const;
        }),
    );
    // Exact match: loadStashes reads the same %gs, so any drift IS a change.
    for (const entry of ordered) {
      if (current.get(entry.ref) !== entry.summary) {
        throw new Error("stash list changed underneath the selection — reselect and retry");
      }
    }
    let dropped = 0;
    for (const entry of ordered) {
      try {
        await runGit(["stash", "drop", "-q", entry.ref], { cwd: root });
        dropped += 1;
      } catch (error) {
        const first = error instanceof GitError ? error.message.split("\n")[0] : String(error);
        throw new Error(`dropped ${dropped} of ${entries.length} stashes, then: ${first}`);
      }
    }
  });
}
