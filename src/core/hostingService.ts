// Forge URL derivation for the browser/PR verbs. This is pure string work: a
// git remote URL identifies the hosting provider (github, gitlab, …), and each
// provider has a fixed URL shape for "open a commit" and "create a pull/merge
// request". No network, no auth — the PR-STATUS half (which branches have a PR)
// is a separate, GitHub-API concern.
//
// The service definitions (regexes + URL templates) are ported from lazygit's
// pkg/commands/hosting_service (MIT). They are facts about each host's web URLs;
// keeping them verbatim is what makes lazygit's own test corpus a valid oracle.

/** A resolved forge for one remote URL. */
export interface ServiceInfo {
  /** e.g. "github", "gitlab". */
  provider: string;
  /** The repo's web root, e.g. "https://github.com/owner/repo". */
  repoUrl: string;
  /** e.g. "owner/repo" (may have >2 segments for azuredevops). */
  repoName: string;
  /** The web host, e.g. "github.com" (a custom/Enterprise host for on-prem).
   *  The GitHub API endpoint derives from this. */
  webDomain: string;
  /** The `owner` capture, e.g. "jesseduffield". Empty for providers whose URLs
   *  aren't owner/repo-shaped (azuredevops, bitbucketServer). */
  owner: string;
  /** The `repo` capture, e.g. "lazygit". Empty for the same providers. */
  repo: string;
}

interface ServiceDefinition {
  provider: string;
  /** Path appended to repoUrl for a PR into the default branch; {{.From}}. */
  prCreateDefault: string;
  /** Path for a PR into a named target branch; {{.From}} and {{.To}}. */
  prCreateTarget: string;
  /** Path for a commit page; {{.CommitHash}}. */
  commit: string;
  /** Remote-URL parsers (SSH + HTTPS). First match wins; named groups feed the
   *  templates below. */
  urlRegexps: RegExp[];
  /** repoUrl template; can reference {{.webDomain}} plus any regex group. */
  repoUrlTemplate: string;
  /** repoName template; regex groups only. */
  repoNameTemplate: string;
}

interface ServiceDomain {
  /** The domain as it appears in the git remote URL. */
  gitDomain: string;
  /** The domain as it appears in web URLs (differs only for custom hosts). */
  webDomain: string;
  definition: ServiceDefinition;
}

const defaultRepoUrlTemplate = "https://{{.webDomain}}/{{.owner}}/{{.repo}}";
const defaultRepoNameTemplate = "{{.owner}}/{{.repo}}";

// Matches "…host/owner/repo(.git)" for both SSH (scp-like and ssh://) and HTTPS
// forms. The trailing "/*" in the second regex swallows an extra slash after
// the colon (git@host:/owner/repo).
const defaultUrlRegexps: RegExp[] = [
  /^(?:https?|ssh):\/\/[^/]+\/(?<owner>.*)\/(?<repo>.*?)(?:\.git)?$/,
  /^(?:.*?@)?.*:\/*(?<owner>.*)\/(?<repo>.*?)(?:\.git)?$/,
];

const githubServiceDef: ServiceDefinition = {
  provider: "github",
  prCreateDefault: "/compare/{{.From}}?expand=1",
  prCreateTarget: "/compare/{{.To}}...{{.From}}?expand=1",
  commit: "/commit/{{.CommitHash}}",
  urlRegexps: defaultUrlRegexps,
  repoUrlTemplate: defaultRepoUrlTemplate,
  repoNameTemplate: defaultRepoNameTemplate,
};

const bitbucketServiceDef: ServiceDefinition = {
  provider: "bitbucket",
  prCreateDefault: "/pull-requests/new?source={{.From}}&t=1",
  prCreateTarget: "/pull-requests/new?source={{.From}}&dest={{.To}}&t=1",
  commit: "/commits/{{.CommitHash}}",
  urlRegexps: [
    /^(?:https?|ssh):\/\/.*\/(?<owner>.*)\/(?<repo>.*?)(?:\.git)?$/,
    /^.*@.*:\/*(?<owner>.*)\/(?<repo>.*?)(?:\.git)?$/,
  ],
  repoUrlTemplate: defaultRepoUrlTemplate,
  repoNameTemplate: defaultRepoNameTemplate,
};

const gitlabServiceDef: ServiceDefinition = {
  provider: "gitlab",
  prCreateDefault: "/-/merge_requests/new?merge_request%5Bsource_branch%5D={{.From}}",
  prCreateTarget:
    "/-/merge_requests/new?merge_request%5Bsource_branch%5D={{.From}}&merge_request%5Btarget_branch%5D={{.To}}",
  commit: "/-/commit/{{.CommitHash}}",
  urlRegexps: defaultUrlRegexps,
  repoUrlTemplate: defaultRepoUrlTemplate,
  repoNameTemplate: defaultRepoNameTemplate,
};

const azdoServiceDef: ServiceDefinition = {
  provider: "azuredevops",
  prCreateDefault: "/pullrequestcreate?sourceRef={{.From}}",
  prCreateTarget: "/pullrequestcreate?sourceRef={{.From}}&targetRef={{.To}}",
  commit: "/commit/{{.CommitHash}}",
  urlRegexps: [
    /^.+@vs-ssh\.visualstudio\.com[:/](?:v3\/)?(?<org>[^/]+)\/(?<project>[^/]+)\/(?<repo>[^/]+?)(?:\.git)?$/,
    /^git@ssh\.dev\.azure\.com.*\/(?<org>.*)\/(?<project>.*)\/(?<repo>.*?)(?:\.git)?$/,
    /^https:\/\/.*@dev\.azure\.com\/(?<org>.*?)\/(?<project>.*?)\/_git\/(?<repo>.*?)(?:\.git)?$/,
    /^https:\/\/.*\/(?<org>.*?)\/(?<project>.*?)\/_git\/(?<repo>.*?)(?:\.git)?$/,
  ],
  repoUrlTemplate: "https://{{.webDomain}}/{{.org}}/{{.project}}/_git/{{.repo}}",
  repoNameTemplate: "{{.org}}/{{.project}}/{{.repo}}",
};

const bitbucketServerServiceDef: ServiceDefinition = {
  provider: "bitbucketServer",
  prCreateDefault: "/pull-requests?create&sourceBranch={{.From}}",
  prCreateTarget: "/pull-requests?create&targetBranch={{.To}}&sourceBranch={{.From}}",
  commit: "/commits/{{.CommitHash}}",
  urlRegexps: [
    /^ssh:\/\/git@.*\/(?<project>.*)\/(?<repo>.*?)(?:\.git)?$/,
    /^https:\/\/.*\/scm\/(?<project>.*)\/(?<repo>.*?)(?:\.git)?$/,
  ],
  repoUrlTemplate: "https://{{.webDomain}}/projects/{{.project}}/repos/{{.repo}}",
  repoNameTemplate: "{{.project}}/{{.repo}}",
};

const giteaServiceDef: ServiceDefinition = {
  provider: "gitea",
  prCreateDefault: "/compare/{{.From}}",
  prCreateTarget: "/compare/{{.To}}...{{.From}}",
  commit: "/commit/{{.CommitHash}}",
  urlRegexps: defaultUrlRegexps,
  repoUrlTemplate: defaultRepoUrlTemplate,
  repoNameTemplate: defaultRepoNameTemplate,
};

const codebergServiceDef: ServiceDefinition = {
  provider: "codeberg",
  prCreateDefault: "/compare/{{.From}}",
  prCreateTarget: "/compare/{{.To}}...{{.From}}",
  commit: "/commit/{{.CommitHash}}",
  urlRegexps: defaultUrlRegexps,
  repoUrlTemplate: defaultRepoUrlTemplate,
  repoNameTemplate: defaultRepoNameTemplate,
};

const serviceDefinitions: ServiceDefinition[] = [
  githubServiceDef,
  bitbucketServiceDef,
  gitlabServiceDef,
  azdoServiceDef,
  bitbucketServerServiceDef,
  giteaServiceDef,
  codebergServiceDef,
];

const defaultServiceDomains: ServiceDomain[] = [
  { gitDomain: "github.com", webDomain: "github.com", definition: githubServiceDef },
  { gitDomain: "bitbucket.org", webDomain: "bitbucket.org", definition: bitbucketServiceDef },
  { gitDomain: "gitlab.com", webDomain: "gitlab.com", definition: gitlabServiceDef },
  { gitDomain: "dev.azure.com", webDomain: "dev.azure.com", definition: azdoServiceDef },
  { gitDomain: "try.gitea.io", webDomain: "try.gitea.io", definition: giteaServiceDef },
  { gitDomain: "codeberg.org", webDomain: "codeberg.org", definition: codebergServiceDef },
];

/** Replace {{.Key}} / {{Key}} placeholders (lazygit's ResolvePlaceholderString). */
function resolvePlaceholders(template: string, vars: Record<string, string>): string {
  let out = template;
  for (const [key, value] of Object.entries(vars)) {
    out = out.replaceAll(`{{.${key}}}`, value).replaceAll(`{{${key}}}`, value);
  }
  return out;
}

/** First matching regex → its named groups, else null. */
function parseRemoteUrl(remoteUrl: string, def: ServiceDefinition): Record<string, string> | null {
  for (const re of def.urlRegexps) {
    const match = re.exec(remoteUrl);
    if (match) {
      return { ...match.groups };
    }
  }
  return null;
}

const definitionByProvider = new Map(serviceDefinitions.map((def) => [def.provider, def]));

/**
 * The lookup list: built-in hosts first (so they win on a substring tie), then
 * user-configured custom hosts. Each config entry is `"provider:webDomain"`
 * (one extra ":" tolerated for a port), keyed by the git domain — a malformed
 * value or unknown provider drops that one entry rather than throwing.
 */
function candidateServiceDomains(services?: Record<string, string>): ServiceDomain[] {
  const domains = [...defaultServiceDomains];
  if (!services) {
    return domains;
  }
  for (const [gitDomain, typeAndDomain] of Object.entries(services)) {
    const sep = typeAndDomain.indexOf(":");
    if (sep === -1) {
      continue;
    }
    const provider = typeAndDomain.slice(0, sep);
    const webDomain = typeAndDomain.slice(sep + 1);
    // Reject a second stray colon beyond an optional port (host:port).
    if (webDomain === "" || (webDomain.match(/:/g)?.length ?? 0) > 1) {
      continue;
    }
    const definition = definitionByProvider.get(provider);
    if (!definition) {
      continue;
    }
    domains.push({ gitDomain, webDomain, definition });
  }
  return domains;
}

/**
 * Identify the forge for a remote URL. Returns null when no known host matches
 * (unsupported service) or the URL can't be parsed into owner/repo — callers
 * surface a terse notice rather than a git-shaped error.
 */
export function resolveService(
  remoteUrl: string,
  services?: Record<string, string>,
): ServiceInfo | null {
  const domain = candidateServiceDomains(services).find((d) => remoteUrl.includes(d.gitDomain));
  if (!domain) {
    return null;
  }
  const matches = parseRemoteUrl(remoteUrl, domain.definition);
  if (!matches) {
    return null;
  }
  const withDomain = { ...matches, webDomain: domain.webDomain };
  return {
    provider: domain.definition.provider,
    repoUrl: resolvePlaceholders(domain.definition.repoUrlTemplate, withDomain),
    repoName: resolvePlaceholders(domain.definition.repoNameTemplate, withDomain),
    webDomain: domain.webDomain,
    // owner/repo only exist for owner/repo-shaped providers; azuredevops and
    // bitbucketServer capture org/project instead, so these come out "".
    owner: matches["owner"] ?? "",
    repo: matches["repo"] ?? "",
  };
}

/** Branch/ref names go into the URL query — encode so a "/", "#", "&", "?" or
 *  other reserved char can't break out of the placeholder. encodeURIComponent
 *  escapes every char that would; it differs from lazygit's url.QueryEscape only
 *  on RFC-3986 sub-delims (`! ' ( )`), which are valid unencoded either way, so
 *  both produce working URLs. */
function encodeRef(ref: string): string {
  return encodeURIComponent(ref);
}

function definitionFor(service: ServiceInfo): ServiceDefinition {
  // provider always comes from a definition we own, so this can't miss.
  return definitionByProvider.get(service.provider) ?? githubServiceDef;
}

/**
 * The web URL for opening a pull/merge request from `from` (a branch name on
 * the forge). `to` empty = into the default branch.
 */
export function pullRequestCreateUrl(service: ServiceInfo, from: string, to?: string): string {
  const def = definitionFor(service);
  const path =
    to === undefined || to === ""
      ? resolvePlaceholders(def.prCreateDefault, { From: encodeRef(from) })
      : resolvePlaceholders(def.prCreateTarget, { From: encodeRef(from), To: encodeRef(to) });
  return service.repoUrl + path;
}

/** The web URL for a commit page. */
export function commitUrl(service: ServiceInfo, commitHash: string): string {
  const def = definitionFor(service);
  return service.repoUrl + resolvePlaceholders(def.commit, { CommitHash: commitHash });
}

export type OriginServiceResult =
  | { ok: true; service: ServiceInfo }
  | { ok: false; reason: "no-remote" | "unsupported" };

/**
 * Resolve the forge for the browser/PR verbs from a repo's remotes. The PR base
 * is `origin` (lazygit hardcodes it); when there is no origin but exactly one
 * remote, use that — but never guess among several, since an arbitrary pick
 * would silently target the wrong repo. Shared by the branch and commit verbs
 * so their remote/host logic can't drift.
 */
export function resolveOriginService(
  remotes: readonly { name: string; urls: readonly string[] }[],
  services?: Record<string, string>,
): OriginServiceResult {
  const chosen =
    remotes.find((remote) => remote.name === "origin") ??
    (remotes.length === 1 ? remotes[0] : undefined);
  const url = chosen?.urls[0];
  if (!url) {
    return { ok: false, reason: "no-remote" };
  }
  const service = resolveService(url, services);
  return service ? { ok: true, service } : { ok: false, reason: "unsupported" };
}
