import type { StatusEntry } from "../../core/types";
import type { SearchClient } from "../../search/fffClient";

/**
 * The uniformity rule (fff UX redesign stages A/B): fff is the MATCHER, the
 * panel's own entries are the CORPUS — hits intersect them, never fff's
 * libgit2 status (git facts keep one source on screen). The substring FLOOR
 * keeps entries the engine cannot see: DELETED files live in the panels but
 * not on disk, and fff's walker skips gitignored dirs ENTIRELY (no
 * index-awareness — review-probed), hiding both the loaded ignored layer and
 * force-added tracked files inside ignored dirs; the floor also catches hits
 * fff ranked out. Renames need nothing special: status runs --no-renames, so
 * a rename is an A entry (on disk, fff sees it) plus a D entry (floor
 * rescues it).
 *
 * synthesizeMissing (the explorer): a hit in fff's index but not yet in the
 * corpus (listing refresh lag) shows as a plain entry rather than hiding.
 */
export function fffFilterEntries(
  client: SearchClient,
  needle: string,
  entries: readonly StatusEntry[],
  options?: { synthesizeMissing?: boolean },
): StatusEntry[] {
  const byPath = new Map(entries.map((entry) => [entry.path, entry]));
  const matched: StatusEntry[] = [];
  const outcome = client.searchFiles(needle, 100);
  for (const hit of outcome.ok ? outcome.hits : []) {
    const entry = byPath.get(hit.path);
    if (entry !== undefined) {
      matched.push(entry);
    } else if (options?.synthesizeMissing) {
      matched.push({
        path: hit.path,
        index: ".",
        worktree: ".",
        isUntracked: false,
        isUnmerged: false,
      });
    }
  }
  const seen = new Set(matched.map((entry) => entry.path));
  const lowered = needle.toLowerCase();
  for (const entry of entries) {
    if (!seen.has(entry.path) && entry.path.toLowerCase().includes(lowered)) {
      matched.push(entry);
    }
  }
  return matched;
}
