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
  constructor() {
    super("git read aborted");
    this.name = "GitAbortError";
  }
}

export function isGitAbortError(error: unknown): error is GitAbortError {
  return error instanceof GitAbortError;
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
  spawnCounter += 1;
  return Bun.spawn(["git", ...args], {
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
}

type Subprocess = ReturnType<typeof spawnGit>;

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
