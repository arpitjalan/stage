import { AsyncLocalStorage } from "node:async_hooks";
import { formatCommandLine, isLogging, logCommand } from "./cmdlog";

export interface RunGitOptions {
  cwd: string;
  /** Exit codes to treat as success (git uses 1 for "differences found" in some modes). */
  acceptExitCodes?: number[];
  /** Text piped to git's stdin (used by `git apply -` and `git commit -F -`). */
  input?: string;
  /** Extra environment variables (used to inject GIT_SEQUENCE_EDITOR/GIT_EDITOR). */
  env?: Record<string, string>;
  /**
   * Kill the child when this aborts (READS ONLY — the mutation queue never
   * passes it: a half-killed write is exactly the index.lock corruption the
   * queue exists to prevent). A killed read rejects with GitAbortError and
   * yields no partial value; callers detect it via isGitAbortError and stay
   * quiet (no error notice).
   */
  signal?: AbortSignal;
  /**
   * Share ONE process with any identical (same argv+cwd) read already in
   * flight. Opt-in, READS ONLY, and NEVER with `input` (a stdin body makes two
   * "identical" argvs different work). Not a result cache: the entry is dropped
   * the moment the process settles, so it collapses only truly concurrent
   * duplicates.
   */
  dedupe?: boolean;
}

export interface GitResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/**
 * A read killed via its AbortSignal. Distinct from GitError so supersede/cleanup
 * cancellation is swallowed silently while real git failures still surface.
 */
export class GitAbortError extends Error {
  constructor(message = "git read aborted") {
    super(message);
    this.name = "GitAbortError";
  }
}

export function isGitAbortError(error: unknown): error is GitAbortError {
  return error instanceof GitAbortError;
}

/** A ref git would read as an OPTION. Separate from GitError because no git
 *  process ran — the refusal happens before the spawn. */
export class GitRefError extends Error {
  readonly ref: string;

  constructor(ref: string) {
    super(`refusing ref that git would read as an option: ${ref}`);
    this.name = "GitRefError";
    this.ref = ref;
  }
}

/**
 * The revision slot of a git command line. `--` separates revs from PATHS
 * only, so a ref named `--output=<path>` reaches git as an OPTION and writes
 * git's output there — or, on `rebase`, `--exec=<cmd>` and it RUNS. Empty and
 * undefined revs drop, preserving the falsy-drop the call sites used to do.
 */
export function revArgs(...revs: (string | undefined)[]): string[] {
  const present = revs.filter((rev): rev is string => rev !== undefined && rev !== "");
  return present.length === 0 ? [] : ["--end-of-options", ...present.map(checkedRev)];
}

/** The refusal alone, for a rev composed into a larger expression or passed to
 *  a command whose rev slot is not trailing — --end-of-options cannot reach
 *  either. Also the layer covering git < 2.24, which lacks the flag. */
export function checkedRev(rev: string): string {
  if (rev.startsWith("-")) {
    throw new GitRefError(rev);
  }
  return rev;
}

export class GitError extends Error {
  readonly args: string[];
  readonly exitCode: number;
  readonly stderr: string;
  /** Some plumbing (e.g. `push --porcelain`) reports machine-readable status here. */
  readonly stdout: string;

  constructor(args: string[], exitCode: number, stderr: string, stdout = "") {
    super(stderr.trim() || `git ${args.join(" ")} exited with code ${exitCode}`);
    this.name = "GitError";
    this.args = args;
    this.exitCode = exitCode;
    this.stderr = stderr;
    this.stdout = stdout;
  }
}

// @pierre/diffs assumes git-style a/ and b/ prefixes when parsing patch headers. Force
// canonical prefixes so user git config (noprefix, mnemonicPrefix, custom prefixes)
// cannot break parsing. Same normalization hunk applies. quotepath=false keeps
// non-ASCII filenames literal in headers instead of C-quoted octal escapes, which
// would defeat the parsers' "diff --git a/…" and "+++ b/…" prefix checks.
export const DIFF_PREFIX_ARGS = [
  "-c",
  "core.quotepath=false",
  "-c",
  "diff.noprefix=false",
  "-c",
  "diff.mnemonicPrefix=false",
  "-c",
  "diff.srcPrefix=a/",
  "-c",
  "diff.dstPrefix=b/",
];

/**
 * The variables that redirect WHICH REPOSITORY git acts on. Every spawn
 * inherits process.env (see spawnGit), so an inherited one splits the session
 * in two: cwd still decides the work tree while GIT_DIR decides the refs and
 * objects — stage names one repo and commits into another. git exports GIT_DIR
 * and GIT_INDEX_FILE inside every hook, so launching stage from one is enough.
 * Identity/behavior vars (GIT_AUTHOR_*, GIT_EDITOR, …) are the user's and stay;
 * stage overrides what it needs per call through options.env.
 */
const GIT_LOCATION_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_COMMON_DIR",
];

/**
 * Drop them, once, before the first repo detection (main.tsx) — which covers
 * boot AND every later re-root, since the session only ever moves by cwd.
 * lazygit does the same in its switch dispatcher (env.UnsetGitLocationEnvVars).
 * ACCEPTED COST: deliberately pointing stage at a bare repo via GIT_DIR +
 * GIT_WORK_TREE stops working — stage cannot represent that anyway. Returns the
 * names that were actually set, so the caller can tell "no repo here" from "no
 * repo here BECAUSE we ignored your GIT_DIR" (main.tsx must not offer to init
 * inside what the user believes is a work tree).
 */
export function clearInheritedGitLocation(): string[] {
  const cleared: string[] = [];
  for (const name of GIT_LOCATION_VARS) {
    if (process.env[name] !== undefined) {
      cleared.push(name);
    }
    delete process.env[name];
  }
  return cleared;
}

// Every child process this session spawns. Test-only observability: the dedup
// suite asserts two concurrent identical reads share ONE spawn by watching this
// counter, so it must increment at the single real spawn site below.
let spawnCounter = 0;

/** Test hook: total git child processes spawned this process. */
export function gitSpawnCount(): number {
  return spawnCounter;
}

function spawnGit(args: string[], options: RunGitOptions) {
  // The command log's single chokepoint: anything spawned inside a runLogged
  // context (the mutation queue, custom commands) is shown to the user; reads
  // never enter that context, so refresh traffic can't spam the log.
  if (isLogging()) {
    logCommand(formatCommandLine(["git", ...args]));
  }
  const token = writeKillContext.getStore();
  // A killed write's task keeps running (the kill reaches processes, not the
  // async function), and its next step must NOT run: unstage's unborn-HEAD
  // fallback would turn the user's abort into `git rm --cached`, staging a
  // deletion of what they asked to leave alone.
  if (token?.killed) {
    throw new GitAbortError("git write aborted");
  }
  spawnCounter += 1;
  // NOT `detached: true`: on POSIX that is setsid, and a git child without the
  // controlling terminal can no longer prompt — a push over https with no
  // credential helper, or an ssh key with a passphrase and no agent, dies with
  // "Device not configured" instead of asking. Descendants are reached by
  // walking the process table instead (killWithDescendants).
  const proc = Bun.spawn(["git", ...args], {
    cwd: options.cwd,
    stdin: options.input !== undefined ? Buffer.from(options.input, "utf8") : "ignore",
    stdout: "pipe",
    stderr: "pipe",
    // LC_ALL=C: some outcomes are only reported as message text (e.g. the exit-0
    // "Applying autostash resulted in conflicts" check) — pin the locale so those
    // checks can't miss under a translated git.
    // GIT_OPTIONAL_LOCKS=0: reads bypass the mutation queue, and `git status`
    // otherwise takes index.lock opportunistically to refresh its stat cache —
    // racing a concurrent `git add` into "Unable to create index.lock".
    env: { ...process.env, LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0", ...options.env },
  });
  if (token) {
    token.procs.add(proc);
    const forget = () => token.procs.delete(proc);
    void proc.exited.then(forget, forget);
  }
  return proc;
}

type Subprocess = ReturnType<typeof spawnGit>;

/**
 * Every live descendant of `root`, parents before children. Read from the
 * process table because git children deliberately stay in OUR process group
 * (see spawnGit): a group signal would be one syscall, but it costs every git
 * child its controlling terminal, which the interactive push/pull prompts need.
 */
function descendantPids(root: number): number[] {
  if (root <= 1) {
    return [];
  }
  let table: string;
  try {
    const ps = Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid="]);
    if (!ps.success) {
      return [];
    }
    table = ps.stdout.toString();
  } catch {
    // No ps (a stripped container): the direct kill is all we have.
    return [];
  }
  const children = new Map<number, number[]>();
  for (const line of table.split("\n")) {
    const fields = line.trim().split(/\s+/);
    const pid = Number(fields[0]);
    const parent = Number(fields[1]);
    if (!Number.isInteger(pid) || !Number.isInteger(parent) || fields.length < 2) {
      continue;
    }
    const siblings = children.get(parent);
    if (siblings) {
      siblings.push(pid);
    } else {
      children.set(parent, [pid]);
    }
  }
  const found: number[] = [];
  const queue = [root];
  while (queue.length > 0) {
    for (const child of children.get(queue.shift()!) ?? []) {
      // Cycles are impossible in a process tree, but a reparented pid read from
      // a racing table must not loop the walk forever.
      if (!found.includes(child)) {
        found.push(child);
        queue.push(child);
      }
    }
  }
  return found;
}

/**
 * Kill a git child AND everything it spawned, returning the descendants it
 * signalled. The descendants are the point: `kill(pid)` alone leaves a blocked
 * gpg running (measured — the grandchild survives, still holding its passphrase
 * prompt), and they are returned because "signalled" is not "gone".
 */
function killWithDescendants(proc: Subprocess): number[] {
  const descendants = descendantPids(proc.pid);
  for (const pid of descendants) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Already gone — its parent's death is enough.
    }
  }
  proc.kill();
  return descendants;
}

/** Resolve once `pid` has left the process table, or the deadline passes.
 *  signal 0 is the portable liveness probe — it delivers nothing. */
async function waitForPidGone(pid: number, deadline: number) {
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await Bun.sleep(10);
  }
}

/**
 * A queued write's kill handle. Writes deliberately have no AbortSignal (a
 * half-killed write is the index corruption the queue exists to prevent), so
 * this is a SEPARATE channel with exactly one caller: the user answering the
 * stalled-write modal. Nothing here may cancel a write that is progressing.
 */
export interface WriteKillToken {
  /** Children spawned inside this token's scope that are still running. */
  readonly procs: Set<Subprocess>;
  /** Set once the user aborted, so the queue can report the task's failure as
   *  a cancellation rather than as git's own error. */
  killed: boolean;
}

const writeKillContext = new AsyncLocalStorage<WriteKillToken>();

export function createWriteKillToken(): WriteKillToken {
  return { procs: new Set(), killed: false };
}

/** Run a queued write inside `token`'s scope; spawns inside it become killable.
 *  The same AsyncLocalStorage idiom as runLogged — one context per queued task. */
export function runKillable<T>(token: WriteKillToken, operation: () => Promise<T>): Promise<T> {
  return writeKillContext.run(token, operation);
}

/**
 * How long the kill waits for the children to actually be gone. A process that
 * ignores SIGTERM must not wedge the caller in place of the write it just
 * ended — after this, the caller proceeds on the (rarer) risk instead.
 */
const KILL_SETTLE_MS = 2_000;

/**
 * Kill the token's live children (and their signers), resolving once they have
 * actually exited. USER-TRIGGERED ONLY.
 *
 * The WAIT is load-bearing for the signer unlock, which spawns a second gpg the
 * moment this resolves: gpg-agent serializes pinentry, so a client asking while
 * the killed one still holds that lock blocks inside a BLOCKING spawnSync with
 * the renderer already suspended — an unanswerable frozen TUI. git is the
 * signer's parent and reaps it, so git's own exit is the signer's death.
 */
export async function killStalledWrite(token: WriteKillToken) {
  token.killed = true;
  const deadline = Date.now() + KILL_SETTLE_MS;
  const gone: Promise<unknown>[] = [];
  for (const proc of token.procs) {
    // The DESCENDANTS are waited on, not just git: a git that dies first
    // reparents its signer, which the signal still reaches but not instantly.
    for (const pid of killWithDescendants(proc)) {
      gone.push(waitForPidGone(pid, deadline));
    }
    gone.push(proc.exited);
  }
  await Promise.race([
    Promise.all(gone),
    new Promise<void>((resolve) => {
      // unref: a pending settle timer must not hold the process open on quit.
      setTimeout(resolve, KILL_SETTLE_MS).unref();
    }),
  ]);
}

/** The raw process outcome, before any acceptExitCodes verdict. */
interface RawResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** Drain one child's stdout/stderr/exit into the raw triple. */
function collect(proc: Subprocess): Promise<RawResult> {
  return Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]).then(([stdout, stderr, exitCode]) => ({ stdout, stderr, exitCode }));
}

/**
 * One in-flight deduped read. `refs` counts live joiners so the process is
 * killed ONLY when the last one aborts — a joiner still awaiting the result
 * must never have it killed underfoot by another's cancellation.
 */
interface InflightRead {
  proc: Subprocess;
  raw: Promise<RawResult>;
  refs: number;
}

const inflightReads = new Map<string, InflightRead>();

function dedupeKey(args: string[], cwd: string) {
  return `${cwd}\0${args.join("\0")}`;
}

/**
 * Wrap a raw result with abort handling: an owned (non-shared) process is
 * killed outright when the signal fires. Resolves/rejects with the process's
 * own outcome otherwise.
 */
function withAbort(raw: Promise<RawResult>, kill: () => void, signal?: AbortSignal) {
  if (!signal) {
    return raw;
  }
  return new Promise<RawResult>((resolve, reject) => {
    const onAbort = () => {
      kill();
      reject(new GitAbortError());
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    raw.then(
      (result) => {
        signal.removeEventListener("abort", onAbort);
        resolve(result);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** Obtain the raw outcome, applying opt-in dedup and abort handling. */
function acquireRaw(args: string[], options: RunGitOptions): Promise<RawResult> {
  const { signal } = options;
  if (signal?.aborted) {
    return Promise.reject(new GitAbortError());
  }
  // Never dedupe stdin work (see the option's doc); mutations never opt in.
  const canDedupe = options.dedupe === true && options.input === undefined;
  if (!canDedupe) {
    const proc = spawnGit(args, options);
    return withAbort(collect(proc), () => proc.kill(), signal);
  }

  const key = dedupeKey(args, options.cwd);
  let entry = inflightReads.get(key);
  if (!entry) {
    const proc = spawnGit(args, options);
    entry = { proc, raw: collect(proc), refs: 0 };
    inflightReads.set(key, entry);
    // Drop the entry once settled so only CONCURRENT calls ever share — a later
    // identical read must spawn fresh (git state may have moved).
    const created = entry;
    void created.raw.finally(() => {
      if (inflightReads.get(key) === created) {
        inflightReads.delete(key);
      }
    });
  }
  entry.refs += 1;
  const shared = entry;
  if (!signal) {
    return shared.raw;
  }
  return new Promise<RawResult>((resolve, reject) => {
    const onAbort = () => {
      shared.refs -= 1;
      // Kill only when no live joiner still wants the shared result — and drop
      // the map entry NOW: between kill and settle a new identical read must
      // spawn fresh, not attach to a corpse and surface its truncated output.
      if (shared.refs <= 0) {
        shared.proc.kill();
        if (inflightReads.get(key) === shared) {
          inflightReads.delete(key);
        }
      }
      reject(new GitAbortError());
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    shared.raw.then(
      (result) => {
        signal.removeEventListener("abort", onAbort);
        resolve(result);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** Run one git command asynchronously so the UI never blocks on repo size. */
export async function runGit(args: string[], options: RunGitOptions): Promise<GitResult> {
  const acceptExitCodes = options.acceptExitCodes ?? [0];
  const { stdout, stderr, exitCode } = await acquireRaw(args, options);

  if (!acceptExitCodes.includes(exitCode)) {
    throw new GitError(args, exitCode, stderr, stdout);
  }

  return { stdout, stderr, exitCode };
}

/** Run one git command, returning stdout and swallowing accepted non-zero exits. */
export async function runGitText(args: string[], options: RunGitOptions) {
  return (await runGit(args, options)).stdout;
}

/**
 * Run one git command, returning stdout as RAW BYTES. Blob content must not
 * pass through UTF-8 decoding: binary detection needs the exact bytes, and a
 * lossy decode-then-reencode would corrupt them.
 */
export async function runGitBytes(args: string[], options: RunGitOptions): Promise<Uint8Array> {
  const acceptExitCodes = options.acceptExitCodes ?? [0];
  if (options.signal?.aborted) {
    throw new GitAbortError();
  }
  const proc = spawnGit(args, options);

  // Byte reads (blob content) never dedupe — large payloads, and the shared
  // text collector would corrupt them — but they still honor cancellation.
  const collectBytes = Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const raced = options.signal
    ? await new Promise<[ArrayBuffer, string, number]>((resolve, reject) => {
        const onAbort = () => {
          proc.kill();
          reject(new GitAbortError());
        };
        options.signal!.addEventListener("abort", onAbort, { once: true });
        collectBytes.then(
          (result) => {
            options.signal!.removeEventListener("abort", onAbort);
            resolve(result as [ArrayBuffer, string, number]);
          },
          (error) => {
            options.signal!.removeEventListener("abort", onAbort);
            reject(error);
          },
        );
      })
    : ((await collectBytes) as [ArrayBuffer, string, number]);
  const [stdout, stderr, exitCode] = raced;

  if (!acceptExitCodes.includes(exitCode)) {
    throw new GitError(args, exitCode, stderr);
  }

  return new Uint8Array(stdout);
}
