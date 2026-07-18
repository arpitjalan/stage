import { useEffect, useRef, useState } from "react";
import {
  type GithubPullRequest,
  buildPullRequestMap,
  fetchPullRequests,
  resolveGithubToken,
} from "../../core/github";
import { resolveService } from "../../core/hostingService";
import type { Branch, Remote } from "../../core/types";

// At most one network fetch per repo in this window (except right after a repo
// switch, which always refetches). The effect re-runs whenever branches or
// remotes change — far more often than PR state does — so this bounds traffic.
const THROTTLE_MS = 15_000;

/**
 * GitHub PR status for the branches panel. Fetches which local branches have a
 * PR (and its state/url) from the GitHub GraphQL API, keyed off `origin` (or the
 * sole github remote). QUIET by design — no token, not github, or a network
 * failure all degrade to an empty map, never a notice; the browser/PR verbs work
 * regardless. Re-fetches when the branch/remote data changes (that's how the
 * initial load, which doesn't bump refreshToken, triggers the first fetch),
 * throttled so a busy session can't spam the API. Returns branch name → PR.
 */
export function usePrStatus(deps: {
  root: string;
  branches: readonly Branch[];
  remotes: readonly Remote[];
  services: Record<string, string> | undefined;
}): Map<string, GithubPullRequest> {
  const { root, branches, remotes, services } = deps;
  const [prMap, setPrMap] = useState<Map<string, GithubPullRequest>>(() => new Map());
  const busyRef = useRef(false);
  const lastFetchRef = useRef<{ root: string; at: number }>({ root: "", at: 0 });
  // Reading prMap.size in the effect would stale-close it; track emptiness here.
  const emptyRef = useRef(true);

  useEffect(() => {
    let disposed = false;
    const clear = () => {
      if (!emptyRef.current && !disposed) {
        emptyRef.current = true;
        setPrMap(new Map());
      }
    };
    const run = async () => {
      if (busyRef.current) {
        return;
      }
      // Hermetic under `bun test`: never touch the network unless a test points
      // us at a local endpoint (the flows use a real local server). Production
      // (NODE_ENV !== "test") always fetches.
      if (process.env["NODE_ENV"] === "test" && !process.env["STAGE_GITHUB_GRAPHQL_ENDPOINT"]) {
        return;
      }
      const config = services;
      // The PR base repo: origin when it's github, else the first github remote.
      const isGithub = (remote: Remote | undefined) =>
        remote?.urls[0] !== undefined &&
        resolveService(remote.urls[0], config)?.provider === "github";
      const origin = remotes.find((remote) => remote.name === "origin");
      const baseRemote = isGithub(origin) ? origin : remotes.find((remote) => isGithub(remote));
      if (!baseRemote) {
        clear();
        return;
      }
      const now = Date.now();
      if (lastFetchRef.current.root === root && now - lastFetchRef.current.at < THROTTLE_MS) {
        return;
      }
      // Commit to an attempt BEFORE resolving the token: stamp the throttle so a
      // failed/empty resolution also waits out the window (no repeated `gh auth
      // token` spawns on FS-churn reloads) and hold busyRef across the awaits so
      // concurrent reloads can't launch overlapping token subprocesses.
      busyRef.current = true;
      lastFetchRef.current = { root, at: now };
      try {
        const serviceInfo = resolveService(baseRemote.urls[0]!, config)!;
        const token = await resolveGithubToken(serviceInfo.webDomain);
        if (disposed) {
          return;
        }
        if (!token) {
          clear();
          return;
        }
        // Remote-side branch names of every tracking branch (deduped).
        const branchNames = [
          ...new Set(
            branches
              .map((branch) => branch.upstream)
              .filter(
                (upstream): upstream is string => upstream !== undefined && upstream.includes("/"),
              )
              .map((upstream) => upstream.slice(upstream.indexOf("/") + 1)),
          ),
        ];
        const prs = await fetchPullRequests(serviceInfo, branchNames, token);
        if (disposed) {
          return;
        }
        const next = buildPullRequestMap(prs, branches, remotes, config);
        emptyRef.current = next.size === 0;
        setPrMap(next);
      } catch {
        // Quiet: offline, auth failure, timeout — the next refresh retries.
      } finally {
        busyRef.current = false;
      }
    };
    void run();
    return () => {
      disposed = true;
    };
    // Re-runs when the data changes (so the async initial load triggers the
    // first fetch); the throttle keeps rapid changes from spamming the API.
  }, [root, branches, remotes, services]);

  return prMap;
}
