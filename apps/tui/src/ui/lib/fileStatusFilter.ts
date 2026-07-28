import type { StatusEntry } from "../../core/types";

/** The files panel's status narrowing (lazygit's Files.OpenStatusFilter). */
export type FileStatusFilter = "all" | "staged" | "unstaged" | "tracked" | "untracked";

export const FILE_STATUS_FILTERS: readonly FileStatusFilter[] = [
  "all",
  "staged",
  "unstaged",
  "tracked",
  "untracked",
];

/**
 * lazygit's predicates (models/file.go deriveStatusFields + filetree's
 * getFilesForDisplay), translated to porcelain v2's "." for unchanged:
 *
 * - staged excludes CONFLICTS via isUnmerged, not via the index letter:
 *   lazygit tests its index column against "U", but porcelain v2 reports the
 *   raw pair, so AA/DD/AU/DU carry a non-U index and would slip through.
 * - tracked is lazygit's `Tracked || HasStagedChanges`, which collapses here:
 *   its untracked-but-staged case ("A ") is an ordinary indexed record in our
 *   parser, so !isUntracked already covers it.
 */
export function matchesStatusFilter(entry: StatusEntry, filter: FileStatusFilter): boolean {
  switch (filter) {
    case "all":
      return true;
    case "staged":
      return !entry.isUnmerged && entry.index !== ".";
    case "unstaged":
      return entry.worktree !== ".";
    case "tracked":
      return !entry.isUntracked;
    case "untracked":
      return entry.isUntracked;
  }
}
