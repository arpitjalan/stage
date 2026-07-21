import type { ReflogEntry } from "../../core/reflog";
import type { Commit } from "../../core/types";

/** One reflog VIEW row: a reflog entry plus a stable, unique selection key. */
export interface ReflogRow {
  sha: string;
  shortHash: string;
  /** The COMMIT's subject (%s) — what the action confirms embed. */
  subject: string;
  /** The reflog subject (%gs) — what the row displays. */
  message: string;
  /** Parent hashes (%P) — carried so a merge copied from the reflog panel
   *  cherry-picks with -m1 (the adapted Commit needs the real parent count). */
  parents: string[];
  /** Identity for selection restore; see buildReflogRows for the shape. */
  key: string;
}

/**
 * Attach a stable identity key to each reflog entry. Shas repeat freely in a
 * reflog, and even (sha, message) pairs duplicate (a checkout ping-pong), so
 * the key folds in an OCCURRENCE index:
 *
 *     key = `${sha}\0${message}\0${nthOccurrenceCountedFromTheOLDESTEnd}`
 *
 * Occurrences are counted from the OLDEST end (iterate reversed) deliberately:
 * the reflog grows at the TOP, so top-anchored counting would renumber every
 * older duplicate's key on each new action and break selection restore
 * constantly. Bottom-anchored keys are stable under top-growth; they only
 * drift when the 500-entry window trims the bottom (rare — and the drift lands
 * selection on an adjacent duplicate, which is benign).
 */
export function buildReflogRows(entries: readonly ReflogEntry[]): ReflogRow[] {
  const seen = new Map<string, number>();
  const keys = Array.from<string>({ length: entries.length });
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    const base = `${entry.sha}\0${entry.message}`;
    const occurrence = seen.get(base) ?? 0;
    seen.set(base, occurrence + 1);
    keys[index] = `${base}\0${occurrence}`;
  }
  return entries.map((entry, index) => ({
    sha: entry.sha,
    shortHash: entry.shortHash,
    subject: entry.subject,
    message: entry.message,
    parents: entry.parents,
    key: keys[index]!,
  }));
}

/**
 * Adapt a reflog row to the Commit shape the history handlers take. author and
 * date are inert for the wired verbs (checkout, reset, cherry-pick, new branch,
 * browse tree — no graph lane, no amendAttribute); parents is carried because
 * cherry-pick needs the real count to pass -m1 for a copied merge commit.
 */
export function reflogRowAsCommit(row: ReflogRow): Commit {
  return {
    hash: row.sha,
    shortHash: row.shortHash,
    subject: row.subject,
    parents: row.parents,
    author: "",
    date: "",
  };
}
