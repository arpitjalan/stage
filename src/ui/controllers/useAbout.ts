import { useEffect, useMemo, useRef, useState } from "react";
import { configPath } from "../../core/config";
import { type GithubTokenSource, resolveGithubTokenSource } from "../../core/github";
import { resolveService } from "../../core/hostingService";
import type { Remote } from "../../core/types";
import { fffAvailability, type FffAvailability } from "../../search/fffClient";
import { VERSION } from "../../version";
import type { AboutRow } from "./useSettings";

/** The host to probe for a token: the github remote the PR feature would use
 *  (origin if it's github, else the first github remote), else github.com so a
 *  repo without a github remote still gets an env/hosts.yml answer. */
function githubHostFor(
  remotes: readonly Remote[],
  services: Record<string, string> | undefined,
): string {
  const isGithub = (remote: Remote | undefined) =>
    remote?.urls[0] !== undefined &&
    resolveService(remote.urls[0], services)?.provider === "github";
  const origin = remotes.find((remote) => remote.name === "origin");
  const base = isGithub(origin) ? origin : remotes.find((remote) => isGithub(remote));
  const url = base?.urls[0];
  return (url ? resolveService(url, services)?.webDomain : undefined) ?? "github.com";
}

/** The about-tab github-token value, terse + lowercase like a notice. */
function tokenSourceLabel(source: GithubTokenSource): string {
  switch (source) {
    case "env":
      return "found via env";
    case "hosts.yml":
      return "found via hosts.yml";
    case "gh":
      return "found via gh";
    case null:
      return "not found";
  }
}

/**
 * The settings about tab's read-only diagnostics. Version and config path are
 * constants; fff availability is a synchronous getter. The github-token probe
 * may spawn `gh auth token` (5s), so it is deferred: it fires ONCE per session,
 * lazily the first time the about tab is shown, and caches for the session's
 * life (stale after a mid-session `gh auth login` — accepted). Until it lands
 * the row reads "checking…".
 *
 * The probe writes only this hook's state, NOT the modal slot — so a resolve
 * arriving after the modal closed updates an unread value, never resurrecting
 * the modal (the applyModal identity hazard the menu load guards against).
 */
export function useAbout(deps: {
  root: string;
  remotes: readonly Remote[];
  services: Record<string, string> | undefined;
  /** True while the settings modal sits on the about tab. */
  onAboutTab: boolean;
}): AboutRow[] {
  const { root, remotes, services, onAboutTab } = deps;
  const githubHost = useMemo(() => githubHostFor(remotes, services), [remotes, services]);
  const probedRef = useRef(false);
  const [fff, setFff] = useState<FffAvailability | "pending">("pending");
  const [tokenSource, setTokenSource] = useState<GithubTokenSource | "pending">("pending");

  useEffect(() => {
    if (!onAboutTab || probedRef.current) {
      return;
    }
    probedRef.current = true;
    // fff availability is synchronous but done here (not in render) so forcing
    // the finder's create attempt stays out of the render path.
    setFff(fffAvailability(root));
    // The resolve ALWAYS writes state — never abandoned on cleanup. A resolve
    // arriving after the tab closed (or a repo switch) updates an unread value,
    // harmless: this is plain hook state, not the modal slot, so it cannot
    // resurrect a closed modal. Gating it on a per-run "disposed" flag would
    // strand the row on "checking…" for the whole session, because probedRef
    // blocks any re-probe.
    void resolveGithubTokenSource(githubHost).then(setTokenSource);
  }, [onAboutTab, root, githubHost]);

  return [
    { label: "version", value: VERSION },
    {
      label: "github token",
      value: tokenSource === "pending" ? "checking…" : tokenSourceLabel(tokenSource),
    },
    { label: "fff", value: fff === "pending" ? "checking…" : fff },
    { label: "config", value: configPath() },
  ];
}
