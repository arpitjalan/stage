import { useEffect, useMemo, useRef, useState } from "react";
import { configPath } from "../../core/config";
import { type GithubTokenSource, resolveGithubTokenSource } from "../../core/github";
import { resolveService } from "../../core/hostingService";
import { formatIdentity, type Identity, readIdentity } from "../../core/identity";
import type { Remote } from "../../core/types";
import { hostAvailability } from "../../host";
import { lspAvailabilitySummary } from "../../lsp/lspClient";
import { fffAvailability, type FffAvailability } from "../../search/fffClient";
import { VERSION } from "../../version";
import { IDENTITY_SCOPES, type AboutRow } from "./useSettings";

/** Identity value while its `git config` read is in flight — "…" avoids
 *  flashing "not set" before the real value lands (both keys still absent
 *  legitimately resolves to "not set"). */
type IdentityValue = Identity | "loading";

function identityRowValue(value: IdentityValue): string {
  return value === "loading" ? "…" : formatIdentity(value);
}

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
  // The LSP binaries-on-PATH summary (Bun.which ×11). Computed in the same
  // effect-gated probe as fff — NEVER in the render path (A1) — so the
  // about-tab render stays free of the sync PATH walk.
  const [lsp, setLsp] = useState<string | null>(null);
  // The agent host reachable from this pane (herdr or cmux). Async because it
  // costs a real round trip — an env read alone would call a dead socket
  // healthy. Like the token probe it only ever writes this hook's state, never
  // the modal slot.
  const [host, setHost] = useState<string | null>(null);
  const [tokenSource, setTokenSource] = useState<GithubTokenSource | "pending">("pending");
  const [identity, setIdentity] = useState<Record<string, IdentityValue>>({
    repo: "loading",
    global: "loading",
  });

  // Identity is FRESH per about-tab open (cheap `git config --get` reads, no
  // spawn concern): the effect keys on onAboutTab, and the return-to-settings
  // reopen (the form is a DIFFERENT modal kind, so onAboutTab genuinely goes
  // false→true) re-fires it — that is how an edit's new value shows on return.
  useEffect(() => {
    if (!onAboutTab) {
      return;
    }
    let cancelled = false;
    setIdentity({ repo: "loading", global: "loading" });
    for (const scope of IDENTITY_SCOPES) {
      // A read failure (a malformed git config exits 128) must not become an
      // unhandledRejection — main.tsx turns those into a hard app crash. Fall
      // back to an unset identity ("not set") rather than tearing the TUI down.
      void readIdentity(root, scope)
        .catch((): Identity => ({ name: null, email: null }))
        .then((value) => {
          if (!cancelled) {
            setIdentity((current) => ({ ...current, [scope]: value }));
          }
        });
    }
    return () => {
      cancelled = true;
    };
  }, [onAboutTab, root]);

  useEffect(() => {
    if (!onAboutTab || probedRef.current) {
      return;
    }
    probedRef.current = true;
    // fff availability is synchronous but done here (not in render) so forcing
    // the finder's create attempt stays out of the render path.
    setFff(fffAvailability(root));
    // Bun.which ×11 is trivially cheap but still kept out of render (A1).
    setLsp(lspAvailabilitySummary());
    // Never rejects (it answers "not answering" instead), so a dead socket
    // cannot become an unhandledRejection the crash handler fatals on.
    void hostAvailability().then(setHost);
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
    { label: "code nav", value: lsp === null ? "checking…" : lsp },
    { label: "agent host", value: host === null ? "checking…" : host },
    { label: "config", value: configPath() },
    // The two identity rows ARE the scope picker: selectable, enter opens the
    // editor. Their order matches IDENTITY_SCOPES (the about-tab cursor index).
    {
      label: "identity (repo)",
      value: identityRowValue(identity.repo ?? "loading"),
      scope: "repo",
    },
    {
      label: "identity (global)",
      value: identityRowValue(identity.global ?? "loading"),
      scope: "global",
    },
  ];
}
