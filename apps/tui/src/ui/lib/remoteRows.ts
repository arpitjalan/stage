import type { Remote, RemoteBranch } from "../../core/types";

/**
 * The remotes panel's two-level rows: remote headers with their branches
 * nested beneath while expanded — the fileTree shape rather than lazygit's
 * drill-into-a-second-context, so `/` filtering, selection restore, and mouse
 * clicks work through the ordinary list machinery.
 */
export type RemoteRow =
  | { kind: "remote"; remote: Remote; expanded: boolean }
  | { kind: "branch"; branch: RemoteBranch };

/**
 * Rows for the current expansion state. `flatten` (an active `/` filter)
 * ignores expansion so every branch row can meet the query — the files
 * panel's filtering precedent.
 */
export function buildRemoteRows(
  remotes: Remote[],
  expanded: ReadonlySet<string>,
  options: { flatten?: boolean } = {},
): RemoteRow[] {
  const rows: RemoteRow[] = [];
  for (const remote of remotes) {
    const isExpanded = options.flatten === true || expanded.has(remote.name);
    rows.push({ kind: "remote", remote, expanded: isExpanded });
    if (isExpanded) {
      for (const branch of remote.branches) {
        rows.push({ kind: "branch", branch });
      }
    }
  }
  return rows;
}

/** Default expansion: a lone remote opens itself (the tab exists to show its
 *  branches); several start collapsed so the remote list reads first. */
export function defaultRemoteExpansion(remotes: Remote[]): ReadonlySet<string> {
  return new Set(remotes.length === 1 ? remotes.map((remote) => remote.name) : []);
}

/** The full "origin/main" name a branch row acts on. */
export function remoteBranchFullName(branch: RemoteBranch): string {
  return `${branch.remote}/${branch.name}`;
}
