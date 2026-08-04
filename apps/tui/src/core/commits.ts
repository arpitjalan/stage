import { GitError, revArgs, runGit, runGitText } from "./gitRunner";
import { parseDelimited } from "./parse";
import { commitIsSigned, signerAvailable } from "./signer";
import type { Commit, CommitDetails, SignatureStatus } from "./types";

// Records are NUL-separated (%x00 — a byte that cannot appear inside a commit
// object) and fields newline-separated (none of these fields can contain a
// newline: %s is the first message line, %h/%H/%cr are generated). Fancier
// control-byte separators like %x1f are NOT safe — commit messages may legally
// contain them, and a crafted subject would fracture parsing.
const RECORD_SEP = "\0";
const FIELD_SEP = "\n";

// Refreshes fire on every save, but `git log` output only changes when the
// queried ref moves — cache by resolved oid (covers both the commits panel and
// per-keystroke branch previews). Small LRU-ish cap; keys are
// `root:ref:limit:follow:pathspec` (the path filter fields last so an embedded
// `:` in a path cannot collide with an earlier field).
const logCache = new Map<string, { oid: string; commits: Commit[] }>();
const LOG_CACHE_MAX = 24;

/** Scope the commits panel to a pathspec (lazygit's <c-s> "filter by path"). */
export interface LogPathFilter {
  pathspec: string;
  /** True only when pathspec is a single tracked file (rename following). */
  follow: boolean;
}

async function resolveOid(root: string, ref: string, signal?: AbortSignal) {
  try {
    return (
      await runGitText(["rev-parse", "--verify", ref], { cwd: root, dedupe: true, signal })
    ).trim();
  } catch {
    return null; // Empty repo or unknown ref; skip caching.
  }
}

/** Load recent commits for the commits panel (or any ref for branch previews). */
export async function loadCommits(
  root: string,
  ref?: string,
  limit = 300,
  signal?: AbortSignal,
  filter?: LogPathFilter,
): Promise<Commit[]> {
  const cacheKey = `${root}:${ref ?? "HEAD"}:${limit}:${
    filter ? (filter.follow ? "F" : "p") : "-"
  }:${filter?.pathspec ?? ""}`;
  const oid = await resolveOid(root, ref ?? "HEAD", signal);
  if (oid) {
    const cached = logCache.get(cacheKey);
    if (cached && cached.oid === oid) {
      return cached.commits;
    }
  }

  // %P (space-separated parent hashes) and %aN (author name) feed the commit
  // graph; neither can contain a newline inside a commit object. %s stays LAST —
  // it is the only free-form field. --topo-order groups each branch's commits
  // together (lazygit's git.log.order default), which is what keeps graph lanes
  // from weaving; it applies to previews too so there is one ordering story.
  const format = `${["%H", "%h", "%cr", "%P", "%aN", "%s"].join("%x0a")}%x00`;
  try {
    const raw = await runGitText(
      [
        "log",
        "--topo-order",
        `--format=${format}`,
        "-n",
        String(limit),
        // --follow must precede the `--`; the pathspec follows it. --follow is
        // only meaningful (and only correct) for a single tracked file, which
        // the caller vouches for via filter.follow. It also has to sit ahead of
        // revArgs: after --end-of-options git reads it as a REVISION.
        ...(filter?.follow ? ["--follow"] : []),
        ...revArgs(ref),
        "--",
        ...(filter ? [filter.pathspec] : []),
      ],
      { cwd: root, dedupe: true, signal },
    );

    const commits = parseDelimited(raw, RECORD_SEP, FIELD_SEP).flatMap(
      ([hash, shortHash, date, parents, author, subject]) => {
        if (!hash || !shortHash) {
          return [];
        }
        return [
          {
            hash,
            shortHash,
            date: date ?? "",
            subject: subject ?? "",
            parents: parents ? parents.split(" ") : [],
            author: author ?? "",
          },
        ];
      },
    );

    if (oid) {
      logCache.set(cacheKey, { oid, commits });
      if (logCache.size > LOG_CACHE_MAX) {
        const oldest = logCache.keys().next().value;
        if (oldest !== undefined) {
          logCache.delete(oldest);
        }
      }
    }
    return commits;
  } catch (error) {
    // A freshly initialized repo has no HEAD yet; treat that as an empty
    // history. ASK, rather than assume: git spends 128 on every fatal it has —
    // a bad object, an unreadable ref, a transient read failure — and taking
    // the code alone renders all of them as "no commits yet", a panel that
    // looks like a new repo and reports nothing. That is not hypothetical: it
    // is what a CI failure showed, an empty commits panel beside a branches
    // panel naming a commit from seconds earlier.
    //
    // `rev-parse -q --verify HEAD` is the discriminator as plumbing (the same
    // question signer.ts asks): exit 1 for an unborn HEAD, 0 with a sha when
    // there is history — so anything else rethrows and reaches the error
    // surface, where a real failure belongs.
    if (error instanceof GitError && error.exitCode === 128) {
      const head = await runGit(["rev-parse", "-q", "--verify", "HEAD"], {
        cwd: root,
        acceptExitCodes: [0, 1],
        signal,
      });
      if (head.exitCode === 1) {
        return [];
      }
    }
    throw error;
  }
}

/**
 * Whether `sha` still names a readable object. Exit code, never stderr prose —
 * the reflog pane uses it to tell a gc-expired entry (an honest empty pane)
 * apart from any other read failure, which belongs on the error surface.
 */
export async function objectExists(root: string, sha: string, signal?: AbortSignal) {
  try {
    await runGitText(["cat-file", "-e", `${sha}^{object}`], { cwd: root, dedupe: true, signal });
    return true;
  } catch (error) {
    if (error instanceof GitError) {
      return false;
    }
    throw error;
  }
}

/** Load full metadata for one commit shown above its patch in the main pane. */
export async function loadCommitDetails(
  root: string,
  hash: string,
  signal?: AbortSignal,
): Promise<CommitDetails> {
  // NUL separators with the free-form %B body LAST: bodies may contain any byte
  // except NUL, so this cannot truncate or fracture. %GS (a signing key's user
  // id) is free-form too, so it must sit INSIDE the record, ahead of the body.
  const show = (fields: string[], readSignal?: AbortSignal) =>
    runGitText(["show", "-s", `--format=${fields.join("%x00")}`, ...revArgs(hash)], {
      cwd: root,
      dedupe: true,
      signal: readSignal,
    });

  // Only a full object id is a sound cache key: callers also pass refs ("HEAD"),
  // which name a different commit after every write.
  const cacheKey = /^[0-9a-f]{40}$/.test(hash) ? `${root}\0${hash}` : null;
  const remembered = cacheKey === null ? undefined : signatureCache.get(cacheKey);
  if (remembered) {
    const raw = await show([...COMMIT_META_FIELDS, "%B"], signal);
    return { ...parseCommitMeta(raw, hash), ...remembered };
  }

  // Verification runs a subprocess INSIDE git — ssh-keygen (~25ms) or gpg,
  // which can block for seconds on a cold agent, a hardware token or a
  // keyserver lookup. The patch spawn racing this one needs no signature data,
  // so the wait is BOUNDED: past the budget the read is aborted, which kills
  // the blocked child (reads are killable by construction — writes are the ones
  // that must never be half-killed), and the commit re-reads without the
  // signature fields. Slow is reported as "cannot verify", never as unsigned.
  // "N" from a box that cannot RUN the signer is not "no signature": git says
  // so (on stderr, which we may not read) and still exits 0, so only the object
  // can tell the two apart — and on such a box EVERY commit reports N. Started
  // WITH the metadata read, never serialized behind it. A resolvable signer
  // spawns nothing at all; without one, commitIsSigned answers the browsable
  // commits from a single indexing pass rather than a read per commit.
  const signatureHeader = signerAvailable(root, signal)
    .then((available) => (available ? false : commitIsSigned(root, hash, signal)))
    // Its own failure is never the commit's failure — the verdict just stays
    // whatever git said.
    .catch(() => false);

  const verifyAbort = new AbortController();
  let verifyTimedOut = false;
  const verifyTimer = setTimeout(() => {
    verifyTimedOut = true;
    verifyAbort.abort();
  }, signatureVerifyTimeoutMs());
  const abortVerify = () => verifyAbort.abort();
  signal?.addEventListener("abort", abortVerify, { once: true });

  let raw: string;
  let verified = true;
  try {
    raw = await show([...COMMIT_META_FIELDS, "%G?", "%GS", "%B"], verifyAbort.signal);
  } catch (error) {
    // git validates the signing config (gpg.format and friends) ONLY when the
    // format string asks it to check a signature, so a typo'd gpg.format turns
    // a `show -s` that used to exit 0 into exit 128 for every SIGNED commit —
    // blanking the message AND the diff. Retry without the signature fields:
    // the commit still renders and its status reads "cannot verify", which is
    // exactly what happened. A genuinely bad object still propagates (the retry
    // fails too), and so does the CALLER's abort — only our own verification
    // timeout is allowed to fall through to the unverified read.
    if (!verifyTimedOut && !(error instanceof GitError)) {
      throw error;
    }
    raw = await show([...COMMIT_META_FIELDS, "%B"], signal);
    verified = false;
  } finally {
    clearTimeout(verifyTimer);
    signal?.removeEventListener("abort", abortVerify);
  }

  const fields = raw.split("\0");
  let verdict = verified
    ? {
        signature: parseSignatureStatus(fields[COMMIT_META_FIELDS.length]),
        signer: fields[COMMIT_META_FIELDS.length + 1] ?? "",
      }
    : { signature: "E" as const, signer: "" };

  // The corrected verdict is remembered like any other: it is read from the
  // object plus a session-long fact, not from a verification that failed to
  // complete.
  if (verdict.signature === "N" && (await signatureHeader)) {
    verdict = { signature: "E", signer: "" };
  }

  if (verified && cacheKey !== null) {
    if (signatureCache.size >= SIGNATURE_CACHE_MAX) {
      const oldest = signatureCache.keys().next().value;
      if (oldest !== undefined) {
        signatureCache.delete(oldest);
      }
    }
    signatureCache.set(cacheKey, verdict);
  }

  return { ...parseCommitMeta(raw, hash, verified ? 2 : 0), ...verdict };
}

/** Split the fields shared by both format variants; `extra` is how many
 *  signature fields sit between the metadata and the body in this record. */
function parseCommitMeta(raw: string, fallbackHash: string, extra = 0) {
  const fields = raw.split("\0");
  const [fullHash, author, email, date] = fields;
  return {
    hash: fullHash?.trim() ?? fallbackHash,
    author: author ?? "",
    email: email ?? "",
    date: date ?? "",
    body: fields
      .slice(COMMIT_META_FIELDS.length + extra)
      .join("\0")
      .trimEnd(),
  };
}

/** Fields that never depend on signing config — present in both format variants. */
const COMMIT_META_FIELDS = ["%H", "%an", "%ae", "%cD"];

/** Generous next to ssh's ~25ms: a warm gpg agent still answers well inside it,
 *  so only a genuinely stuck verification pays, and it pays once. Read per call
 *  (not at module scope) so a test can shorten it without importing first. */
function signatureVerifyTimeoutMs() {
  const override = Number(process.env["STAGE_SIGNATURE_TIMEOUT_MS"]);
  return Number.isFinite(override) && override > 0 ? override : 2_000;
}

/**
 * A verdict is immutable per object, but reflog views take the REFRESH-scoped
 * cache key (their entries move), so without this every watcher tick re-ran a
 * verification subprocess for a fact that cannot have changed. Keyed by object,
 * bounded like logCache.
 *
 * Only COMPLETED verifications land here. A fallback verdict must never stick:
 * it means we could not ask, so caching it would freeze "cannot verify" onto a
 * commit for the session even after the agent unlocks. The one staleness this
 * accepts is a mid-session change to git's SIGNING config — rare, requires an
 * explicit `git config`, and shows the previous verdict until restart.
 */
const signatureCache = new Map<string, { signature: SignatureStatus; signer: string }>();
const SIGNATURE_CACHE_MAX = 256;

const SIGNATURE_STATUSES = new Set<string>(["G", "B", "U", "X", "Y", "R", "E", "N"]);

/** A status git may add in some future version reads as "cannot verify", never
 *  as "N" — claiming "no signature" about a commit we don't understand lies.
 *  An absent field (%G? always emits a character) is the exception: nothing was
 *  claimed, so it stays silent. Exported because no fixture can make real git
 *  emit an unknown character, so the rule is only reachable directly. */
export function parseSignatureStatus(raw: string | undefined): SignatureStatus {
  const status = raw?.trim() ?? "";
  if (status === "") {
    return "N";
  }
  return SIGNATURE_STATUSES.has(status) ? (status as SignatureStatus) : "E";
}
