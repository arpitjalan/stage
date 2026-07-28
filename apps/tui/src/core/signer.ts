import fs from "node:fs";
import path from "node:path";
import { formatCommandLine, logAction, logCommand } from "./cmdlog";
import { runGit, runGitText } from "./gitRunner";

/**
 * Is git's configured signer program actually on this box? Availability is a
 * VALUE (the src/search and src/lsp pattern), because a missing signer is
 * INVISIBLE in git's output: it prints "cannot run gpg" to stderr — which we
 * may not parse — and still exits 0 with %G? = N, exactly what an unsigned
 * commit reports. Without this fact a signed commit on a box with no gnupg
 * reads as "not signed", which is a lie about the commit.
 */

/** git's default program per gpg.format (gpg-interface.c). */
const DEFAULT_PROGRAM: Record<string, string> = {
  openpgp: "gpg",
  ssh: "ssh-keygen",
  x509: "gpgsm",
};

// One resolution per repo root, kept for the session: config plus a filesystem
// probe, neither of which a refresh can change. The accepted staleness is a
// signer INSTALLED mid-session — rarer than the agent-unlock case the signature
// cache already refuses to freeze.
const availability = new Map<string, boolean>();

/** Test seam: forget the resolved availability (a fixture rewrites its config). */
export function clearSignerAvailability() {
  availability.clear();
  signedByRoot.clear();
}

/**
 * Which of the recent commits carry a signature header, learned in ONE read.
 *
 * Without a signer every commit reports %G? = N, so telling signed from
 * unsigned costs a read of the OBJECT — and doing that per commit put a second
 * spawn on every first visit to a commit. `--pretty=raw` prints the raw headers
 * WITHOUT invoking a signer, so one pass over the commits the panel can reach
 * answers for all of them at once.
 *
 * This is an INDEX, not a sampled gate: a commit the pass never saw (an older
 * one, another branch, a reflog entry, anything committed since) still gets its
 * own read, so the answer stays exact rather than trading correctness for the
 * saved spawns. Bounded by the same 300 loadCommits shows.
 */
const SIGNATURE_SCAN_COMMITS = 300;

interface SignatureScan {
  /** Shas the scan covered — absence means "not looked at", not "unsigned". */
  seen: Set<string>;
  signed: Set<string>;
}

const signedByRoot = new Map<string, Promise<SignatureScan>>();

function scanSignatures(root: string, signal?: AbortSignal): Promise<SignatureScan> {
  const running = signedByRoot.get(root);
  if (running) {
    return running;
  }
  // Cache the PROMISE: several commit views open at once on startup, and each
  // would otherwise start its own scan before the first one landed.
  const scan = runGitText(
    ["log", `--max-count=${SIGNATURE_SCAN_COMMITS}`, "--pretty=raw"],
    // 128 = no HEAD yet; an unborn repo has nothing to scan.
    { cwd: root, acceptExitCodes: [0, 128], dedupe: true, signal },
  )
    .then((raw) => {
      const seen = new Set<string>();
      const signed = new Set<string>();
      let current = "";
      for (const line of raw.split("\n")) {
        // Only column 0 can be a header: --pretty=raw indents the message by
        // four spaces and folds the signature's own lines by one.
        if (line.startsWith("commit ")) {
          current = line.slice("commit ".length).trim();
          seen.add(current);
        } else if (current !== "" && line.startsWith("gpgsig")) {
          signed.add(current);
        }
      }
      return { seen, signed };
    })
    .catch(() => ({ seen: new Set<string>(), signed: new Set<string>() }));
  signedByRoot.set(root, scan);
  return scan;
}

/**
 * Does this commit carry a signature header? Answered from the one-pass index
 * when it covered the object, and by reading the object itself otherwise.
 */
export async function commitIsSigned(root: string, hash: string, signal?: AbortSignal) {
  const scan = await scanSignatures(root, signal);
  if (scan.seen.has(hash)) {
    return scan.signed.has(hash);
  }
  return hasSignatureHeader(root, hash, signal);
}

/** True when the program git would exec to make or check a signature exists. */
export async function signerAvailable(root: string, signal?: AbortSignal): Promise<boolean> {
  const cached = availability.get(root);
  if (cached !== undefined) {
    return cached;
  }
  const found = programExists(root, await resolveSignerProgram(root, signal));
  availability.set(root, found);
  return found;
}

/** A bare name is looked up on PATH exactly as git's exec would; anything with
 *  a separator is a path git execs directly (relative to the repo). */
function programExists(root: string, program: string) {
  return program.includes("/")
    ? isExecutable(path.resolve(root, program))
    : Bun.which(program) !== null;
}

function isExecutable(file: string) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * One `git config -z --get-regexp` section as a lowercase-keyed map. Exit 1
 * means the section is unset, not an error.
 *
 * `null` is a key present with NO value (`[commit]\n\tgpgsign`), which git
 * spells as implicit TRUE — a distinct fact from the empty value `gpgsign =`,
 * which git reads as false (git_parse_maybe_bool: NULL ⇒ true, "" ⇒ false).
 */
async function readConfigSection(root: string, pattern: string, signal?: AbortSignal) {
  // -z because a program path may contain anything but NUL.
  const raw = await runGitText(["config", "-z", "--get-regexp", pattern], {
    cwd: root,
    acceptExitCodes: [0, 1],
    dedupe: true,
    signal,
  });
  const config = new Map<string, string | null>();
  for (const record of raw.split("\0")) {
    if (record === "") {
      continue;
    }
    // Each record is `key\nvalue`, and only the FIRST newline separates them;
    // NO newline at all is the valueless key above.
    const split = record.indexOf("\n");
    config.set(
      (split === -1 ? record : record.slice(0, split)).toLowerCase(),
      split === -1 ? null : record.slice(split + 1),
    );
  }
  return config;
}

/** Which program git would exec for `format`, per its own precedence. */
function programFor(config: Map<string, string | null>) {
  const format = config.get("gpg.format") || "openpgp";
  // gpg.program is the openpgp format's program ONLY (git treats it as an alias
  // for gpg.openpgp.program); other formats take gpg.<format>.program.
  const configured =
    config.get(`gpg.${format}.program`) ??
    (format === "openpgp" ? config.get("gpg.program") : undefined);
  return { format, program: configured || DEFAULT_PROGRAM[format] || "gpg" };
}

async function resolveSignerProgram(root: string, signal?: AbortSignal) {
  return programFor(await readConfigSection(root, "^gpg\\.", signal)).program;
}

// ── unlocking the signing agent ───────────────────────────────────────────────

/** What git would do to sign here, as the unlock action needs to see it. */
export interface SigningSetup {
  /** commit.gpgsign is on, or a signing key is named — either way, writes sign. */
  configured: boolean;
  /** gpg.format: openpgp (the default), ssh, or x509. */
  format: string;
  /** The program git execs to sign. */
  program: string;
  /** Is that program on this box? */
  available: boolean;
}

/** git's own bool spelling (`git config --type=bool` accepts all of these),
 *  including the valueless key it reads as true — a repo that signs every
 *  commit through `[commit]\n\tgpgsign` must not read as "not configured". */
function isTrue(value: string | null | undefined) {
  return value === null || (value !== undefined && /^(true|yes|on|1)$/i.test(value.trim()));
}

/** How git is set up to sign in this repo — one config read, no signer spawn. */
export async function readSigningSetup(root: string, signal?: AbortSignal): Promise<SigningSetup> {
  const config = await readConfigSection(
    root,
    "^(commit\\.gpgsign|tag\\.gpgsign|user\\.signingkey|gpg\\..*)$",
    signal,
  );
  const { format, program } = programFor(config);
  return {
    // A named key alone counts: `git commit -S` and tag.gpgSign both sign
    // without commit.gpgsign, and all of them want the same agent unlocked.
    configured:
      isTrue(config.get("commit.gpgsign")) ||
      isTrue(config.get("tag.gpgsign")) ||
      // A valueless user.signingkey names no key (git errors on reading it),
      // so `||` — not `??` — is the right collapse here.
      (config.get("user.signingkey") || "") !== "",
    format,
    program,
    available: programExists(root, program),
  };
}

export type UnlockResult =
  /** The signer answered: whatever it needed, it has now. */
  | { status: "unlocked" }
  /** Nothing to unlock here — a notice, and no spawn happened. */
  | { status: "refused"; reason: string }
  /** The signer was asked and said no (a cancelled passphrase prompt). */
  | { status: "failed"; reason: string };

/** The message on the throwaway commit object, so a stray one is identifiable. */
const UNLOCK_MESSAGE = "stage: unlock signing agent";

/**
 * Make git's signing agent cached, by letting it prompt on the REAL terminal.
 *
 * Stage never sees the passphrase: gpg collects it through its own pinentry,
 * exactly as it does in a shell. The terminal is handed over the way custom
 * commands hand it to `gh` (inherited stdio, the caller suspending the renderer
 * around it), and the tty comes from the caller because the terminal is
 * src/ui's to know about.
 *
 * TWO PHASES on purpose: everything asynchronous (the config reads, the tree
 * lookup) resolves here, and the returned `run` is a synchronous, BLOCKING
 * handover — so the caller's suspend brackets exactly the spawns and nothing
 * else, and a refusal never flickers the screen.
 *
 * The signing step is `commit-tree -S` rather than a direct gpg call so it goes
 * through git's OWN config resolution (gpg.format, gpg.program,
 * user.signingkey) and cannot drift from what a real commit does. It touches no
 * ref, no index and no worktree — it writes ONE unreachable commit object,
 * which gc prunes; that is the accepted cost, and there is deliberately no
 * cleanup path for it.
 */
export async function planSignerUnlock(
  root: string,
  options: { tty: string | null },
): Promise<{ status: "refused"; reason: string } | { run: () => UnlockResult }> {
  const setup = await readSigningSetup(root);
  if (!setup.configured) {
    return { status: "refused", reason: "signing is not configured — nothing to unlock" };
  }
  if (setup.format === "ssh") {
    // ssh-agent is a different mechanism with its own unlock (ssh-add); saying
    // so beats pretending gpg-agent is involved.
    return { status: "refused", reason: "ssh signing — unlock it with ssh-add" };
  }
  if (!setup.available) {
    return { status: "refused", reason: `${setup.program} not found — nothing to unlock` };
  }
  if (options.tty === null) {
    return { status: "refused", reason: "no terminal to hand over — unlock gpg from a shell" };
  }
  // GPG_TTY is REQUIRED (measured): without it the signing step dies with
  // "Inappropriate ioctl for device" instead of ever prompting.
  const env = { ...process.env, GPG_TTY: options.tty };
  const agentConnect = resolveAgentConnect(root, setup.program);
  const treeArgs = await unlockTreeArgs(root);

  return {
    run: () => {
      logAction("unlocking the signing agent");
      // ALSO required (measured): the agent caches the tty of whichever client
      // started it, so a fresh GPG_TTY alone can leave pinentry drawing on the
      // tty of a session that is already closed. This repoints it, and it must
      // run BEFORE the signing spawn. A missing binary means we cannot
      // repoint — GPG_TTY alone often suffices, so the unlock still gets its
      // attempt rather than refusing outright.
      if (agentConnect !== null) {
        const repointed = handOverTerminal([agentConnect, "updatestartuptty", "/bye"], root, env, {
          fallbackMs: AGENT_TIMEOUT_MS,
          label: "the agent",
        });
        if (!repointed.ok) {
          return { status: "failed", reason: repointed.error };
        }
      }
      const signed = handOverTerminal(
        ["git", "commit-tree", "-S", "-m", UNLOCK_MESSAGE, ...treeArgs],
        root,
        env,
        { fallbackMs: SIGN_TIMEOUT_MS, label: "the signer" },
      );
      if (!signed.ok) {
        return { status: "failed", reason: signed.error };
      }
      if (signed.exitCode !== 0) {
        // No prose to quote: the signer's own message went to the handed-over
        // terminal, which the resumed TUI paints over. The exit code is what
        // survives, and "not unlocked" is the fact that matters.
        const code = signed.exitCode === null ? "" : ` (exit ${signed.exitCode})`;
        return { status: "failed", reason: `signer not unlocked${code}` };
      }
      return { status: "unlocked" };
    },
  };
}

/** `-p HEAD HEAD^{tree}`, or just the empty tree in a repo with no commit yet
 *  (nothing to parent, and no tree to reuse). */
async function unlockTreeArgs(root: string): Promise<string[]> {
  const head = await runGit(["rev-parse", "-q", "--verify", "HEAD"], {
    cwd: root,
    acceptExitCodes: [0, 1],
  });
  if (head.exitCode === 0) {
    return ["-p", "HEAD", "HEAD^{tree}"];
  }
  // -w so commit-tree finds it; hash-object computes the right empty tree for
  // the repo's object format, which a hardcoded sha1 constant would not.
  const empty = await runGitText(["hash-object", "-t", "tree", "-w", "--stdin"], {
    cwd: root,
    input: "",
  });
  return [empty.trim()];
}

/**
 * The `gpg-connect-agent` belonging to the SAME installation as the configured
 * signer: it ships beside it, and a PATH lookup can find a different one
 * (homebrew next to nix next to macports), which would talk to a different
 * agent than the one about to be asked for a signature.
 */
function resolveAgentConnect(root: string, program: string): string | null {
  if (program.includes("/")) {
    const sibling = path.join(path.dirname(path.resolve(root, program)), "gpg-connect-agent");
    if (isExecutable(sibling)) {
      return sibling;
    }
  }
  // The live PATH, explicitly: Bun.which() otherwise searches the PATH the
  // process STARTED with, which is not what a spawn would follow.
  return Bun.which("gpg-connect-agent", { PATH: process.env["PATH"] });
}

/**
 * Every handover is BOUNDED, because it blocks the event loop with the renderer
 * suspended: nothing can react while it runs — not a keypress, not the stalled
 * write watchdog, which instruments the async mutation queue and not this — so
 * an unbounded wait is a TUI only ctrl+c can leave, taking the typed commit
 * message with it. The case it really catches is pinentry drawn on the agent's
 * cached startup tty (a session already closed) when no gpg-connect-agent was
 * there to repoint it, which the unlock deliberately proceeds without.
 *
 * Generous: the user is typing a passphrase into pinentry on the other side.
 */
const SIGN_TIMEOUT_MS = 120_000;

/** The repoint only talks to the agent (starting it if need be) — it prompts
 *  for nothing, so it has no reason to take a human's worth of time. */
const AGENT_TIMEOUT_MS = 15_000;

/** Read PER CALL so a test can shorten it — the STAGE_STALL_MS idiom. */
function handoverTimeoutMs(fallback: number) {
  const override = Number(process.env["STAGE_SIGN_TIMEOUT_MS"]);
  return Number.isFinite(override) && override > 0 ? override : fallback;
}

/** Run one command attached to the real terminal, the same inherited-stdio
 *  handover ui/lib/shellCommand performs for custom commands. Deliberately not
 *  gitRunner: its spawns are piped, which is exactly what a passphrase prompt
 *  cannot work with. */
function handOverTerminal(
  argv: string[],
  root: string,
  env: Record<string, string | undefined>,
  bound: { fallbackMs: number; label: string },
): { ok: true; exitCode: number | null } | { ok: false; error: string } {
  logCommand(formatCommandLine(argv));
  const timeout = handoverTimeoutMs(bound.fallbackMs);
  try {
    const result = Bun.spawnSync(argv, {
      cwd: root,
      timeout,
      stdin: "inherit",
      // stdout is the ONE fd not handed over: it carries git's answer (the new
      // object's id) and the agent's "OK", neither of which is the user's
      // business. Nothing prompts on it — pinentry talks to GPG_TTY directly,
      // and gpg's own messages go to stderr, which the user must see.
      stdout: "pipe",
      stderr: "inherit",
      env,
    });
    if (result.exitedDueToTimeout) {
      return {
        ok: false,
        error: `${bound.label} did not answer in ${Math.round(timeout / 1000)}s — its prompt may be on a terminal you cannot see`,
      };
    }
    return { ok: true, exitCode: result.exitCode };
  } catch (error) {
    // A spawn failure must stay in-contract — a throw here would reach the
    // unhandledRejection handler and take the TUI down.
    return { ok: false, error: (error as Error).message };
  }
}

/**
 * Does the raw object carry a signature header? Only asked when %G? said "no
 * signature" AND the signer is missing — the one case where git's answer and
 * the object disagree.
 */
export async function hasSignatureHeader(root: string, hash: string, signal?: AbortSignal) {
  const raw = await runGitText(["cat-file", "commit", hash], { cwd: root, dedupe: true, signal });
  // Headers end at the first blank line; a body line starting with "gpgsig"
  // would otherwise pass for one.
  const headers = raw.split("\n\n", 1)[0] ?? "";
  return headers.split("\n").some((line) => line.startsWith("gpgsig"));
}
