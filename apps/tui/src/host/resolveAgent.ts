/**
 * Which agent a review should go to, decided from an `agent.list` snapshot and
 * who we are. Pure and separate from the socket because this is the only part
 * with judgement in it: the transport either answers or it doesn't, but picking
 * the wrong pane sends a review into someone else's session.
 */

/** This stage pane's own coordinates, from the HERDR_* environment. */
export interface HostSelf {
  paneId: string;
  tabId: string;
  workspaceId: string;
}

/** One row of `agent.list`, already narrowed to the fields we consume. */
export interface AgentRow {
  paneId: string;
  tabId: string;
  workspaceId: string;
  /** The runtime: "claude", "grok", … */
  agent: string;
  /** An OPEN string, never a union — a live server returned `done`, which is
   *  outside the set herdr's own CLI documents. */
  status: string;
  /** Only present when the agent was renamed / has a cwd / reports a title. */
  name?: string;
  cwd?: string;
  title?: string;
}

export type Resolution =
  | { kind: "one"; agent: AgentRow }
  | { kind: "several"; agents: AgentRow[] }
  | { kind: "none" };

/**
 * Rules, in order:
 *
 * 1. Never ourselves. Stage launched FROM an agent pane inherits that pane's
 *    HERDR_PANE_ID, so our own host is in the list and would otherwise be a
 *    candidate to send to.
 * 2. Never another workspace. Cross-workspace sends are out of scope
 *    permanently, so a foreign row is dropped rather than offered.
 * 3. Sole agent in our TAB wins, even when the workspace holds others — a stage
 *    pane split beside its agent is the tightest signal there is.
 * 4. else sole agent in the workspace wins.
 * 5. else ≥2 candidates: the reviewer picks (rows stay in `agent.list` order).
 *
 * No cwd/repo filtering: workspace scoping already does that job, and matching
 * paths would false-negative on worktrees and subdirectories (a live row's
 * `foreground_cwd` was a worktree, not the repo root).
 */
export function resolveAgents(rows: readonly AgentRow[], self: HostSelf): Resolution {
  const candidates = rows.filter(
    (row) => row.paneId !== self.paneId && row.workspaceId === self.workspaceId,
  );
  const inTab = candidates.filter((row) => row.tabId === self.tabId);
  // Tab narrowing only fires when it yields exactly one: two agents beside us
  // are as ambiguous as two anywhere in the workspace.
  if (inTab.length === 1) {
    return { kind: "one", agent: inTab[0]! };
  }
  if (candidates.length === 1) {
    return { kind: "one", agent: candidates[0]! };
  }
  return candidates.length === 0 ? { kind: "none" } : { kind: "several", agents: candidates };
}
