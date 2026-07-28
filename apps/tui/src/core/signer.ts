import fs from "node:fs";
import path from "node:path";
import { runGitText } from "./gitRunner";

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
  const program = await resolveSignerProgram(root, signal);
  // A bare name is looked up on PATH exactly as git's exec would; anything with
  // a separator is a path git execs directly (relative to the repo).
  const found = program.includes("/")
    ? isExecutable(path.resolve(root, program))
    : Bun.which(program) !== null;
  availability.set(root, found);
  return found;
}

function isExecutable(file: string) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function resolveSignerProgram(root: string, signal?: AbortSignal) {
  // One spawn for the whole gpg.* section; exit 1 means "no keys set", not an
  // error. -z because a program path may contain anything but NUL.
  const raw = await runGitText(["config", "-z", "--get-regexp", "^gpg\\."], {
    cwd: root,
    acceptExitCodes: [0, 1],
    dedupe: true,
    signal,
  });
  const config = new Map<string, string>();
  for (const record of raw.split("\0")) {
    if (record === "") {
      continue;
    }
    // Each record is `key\nvalue`, and only the FIRST newline separates them.
    const split = record.indexOf("\n");
    config.set(
      (split === -1 ? record : record.slice(0, split)).toLowerCase(),
      split === -1 ? "" : record.slice(split + 1),
    );
  }
  const format = config.get("gpg.format") || "openpgp";
  // gpg.program is the openpgp format's program ONLY (git treats it as an alias
  // for gpg.openpgp.program); other formats take gpg.<format>.program.
  const configured =
    config.get(`gpg.${format}.program`) ??
    (format === "openpgp" ? config.get("gpg.program") : undefined);
  return configured || DEFAULT_PROGRAM[format] || "gpg";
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
