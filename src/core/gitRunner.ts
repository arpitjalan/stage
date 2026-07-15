import { formatCommandLine, isLogging, logCommand } from "./cmdlog";

export interface RunGitOptions {
  cwd: string;
  /** Exit codes to treat as success (git uses 1 for "differences found" in some modes). */
  acceptExitCodes?: number[];
  /** Text piped to git's stdin (used by `git apply -` and `git commit -F -`). */
  input?: string;
  /** Extra environment variables (used to inject GIT_SEQUENCE_EDITOR/GIT_EDITOR). */
  env?: Record<string, string>;
}

export interface GitResult {
  stdout: string;
  stderr: string;
  exitCode: number;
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

function spawnGit(args: string[], options: RunGitOptions) {
  // The command log's single chokepoint: anything spawned inside a runLogged
  // context (the mutation queue, custom commands) is shown to the user; reads
  // never enter that context, so refresh traffic can't spam the log.
  if (isLogging()) {
    logCommand(formatCommandLine(["git", ...args]));
  }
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

/** Run one git command asynchronously so the UI never blocks on repo size. */
export async function runGit(args: string[], options: RunGitOptions): Promise<GitResult> {
  const acceptExitCodes = options.acceptExitCodes ?? [0];
  const proc = spawnGit(args, options);

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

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
  const proc = spawnGit(args, options);

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  if (!acceptExitCodes.includes(exitCode)) {
    throw new GitError(args, exitCode, stderr);
  }

  return new Uint8Array(stdout);
}
