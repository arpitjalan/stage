// GitHub pull-request STATUS — the one part of stage that talks to a network
// API rather than the git binary. It answers "which local branches have an open
// PR, and where" so the branches panel can mark them. Ported from lazygit's
// pkg/commands/git_commands/github.go + the token discovery in go-gh's
// pkg/auth (MIT): a GraphQL query straight to the GitHub API over HTTPS, with
// the auth token discovered from the environment, gh's config file, or `gh`
// itself. It NEVER shells to `gh` for data — only, as a last resort, for the
// token when it lives in the OS keyring.

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type ServiceInfo, resolveService } from "./hostingService";
import type { Branch, Remote } from "./types";

export type PullRequestState = "OPEN" | "CLOSED" | "MERGED" | "DRAFT";

/** GitHub's StatusState, collapsed to what a one-cell badge can say. ERROR and
 *  FAILURE both read as failing; EXPECTED (a required check that has not
 *  reported) is pending. A PR with no CI at all reports none. */
export type CheckState = "SUCCESS" | "FAILURE" | "PENDING";

export interface GithubPullRequest {
  /** The branch the PR is FROM, e.g. "feature/x". */
  headRefName: string;
  number: number;
  state: PullRequestState;
  /** The PR's web URL. */
  url: string;
  /** The head repo owner's login (lowercased comparisons happen at map time) —
   *  distinguishes same-named branches across forks. */
  ownerLogin: string;
  /** CI rollup for the PR's head commit; absent when the repo runs no checks,
   *  which is NOT the same as passing and must not render as a tick. */
  checks?: CheckState;
}

// A generous single-request cap. lazygit chunks concurrent requests for huge
// repos; stage's typical branch count is small, so one query with per-branch
// aliases suffices — bounded here so a pathological repo can't build a giant one.
const MAX_BRANCHES = 100;

// lazygit's main-branch list (config.Git.MainBranches default). A closed/merged
// PR on these is treated as noise and hidden.
const MAIN_BRANCHES = ["master", "main"];

// GitHub tenancy (Enterprise Cloud with data residency) hosts, e.g.
// "acme.ghe.com" — go-gh treats these (and github.localhost) as dotcom-style
// for token selection, not as GitHub Enterprise SERVER.
const TENANCY_SUFFIX = ".ghe.com";
const LOCALHOST = "github.localhost";

/** Normalise a host the way go-gh's NormalizeHostname does: *.github.com →
 *  github.com, *.github.localhost → github.localhost, and a tenancy subdomain
 *  sub.acme.ghe.com → acme.ghe.com. */
function normalizeGithubHost(host: string): string {
  const h = host.toLowerCase();
  if (h === "github.com" || h.endsWith(".github.com")) {
    return "github.com";
  }
  if (h === LOCALHOST || h.endsWith(`.${LOCALHOST}`)) {
    return LOCALHOST;
  }
  if (h.endsWith(TENANCY_SUFFIX)) {
    const before = h.slice(0, -TENANCY_SUFFIX.length);
    const lastDot = before.lastIndexOf(".");
    return `${before.slice(lastDot + 1)}${TENANCY_SUFFIX}`;
  }
  return h;
}

/** go-gh's dotcom classification: github.com, a tenancy host, or
 *  github.localhost all use GH_TOKEN/GITHUB_TOKEN; only GitHub Enterprise
 *  Server uses the *_ENTERPRISE_TOKEN pair. */
function isDotComStyle(host: string): boolean {
  const normalized = normalizeGithubHost(host);
  return (
    normalized === "github.com" || normalized === LOCALHOST || normalized.endsWith(TENANCY_SUFFIX)
  );
}

/** True for github.com (or a subdomain); false for GitHub Enterprise Server. */
export function isGithubService(serviceInfo: ServiceInfo): boolean {
  return serviceInfo.provider === "github";
}

/**
 * The GraphQL endpoint for a host: github.com uses the api. subdomain; an
 * Enterprise Server hangs it off the web host. `STAGE_GITHUB_GRAPHQL_ENDPOINT`
 * overrides it for tests (a real local server, no mocking the fetch).
 */
export function graphQLEndpoint(webDomain: string): string {
  const override = process.env["STAGE_GITHUB_GRAPHQL_ENDPOINT"];
  if (override) {
    return override;
  }
  return normalizeGithubHost(webDomain) === "github.com"
    ? "https://api.github.com/graphql"
    : `https://${webDomain}/api/graphql`;
}

// ── token discovery (go-gh's auth.TokenForHost order) ───────────────────────

/** Env token: GH_TOKEN/GITHUB_TOKEN for github.com; the *_ENTERPRISE_TOKEN
 *  pair otherwise. */
export function githubTokenFromEnv(host: string): string | null {
  const names = isDotComStyle(host)
    ? ["GH_TOKEN", "GITHUB_TOKEN"]
    : ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"];
  for (const name of names) {
    const value = process.env[name];
    if (value) {
      return value;
    }
  }
  return null;
}

/**
 * Pull the host's `oauth_token` out of gh's hosts.yml text WITHOUT a YAML dep:
 * find the top-level `<host>:` block and take the SHALLOWEST oauth_token in it
 * (gh nests a per-user copy deeper; the host-level one is what go-gh reads).
 * Pure so it can be unit-tested against fixture files.
 */
export function oauthTokenFromHostsYml(content: string, host: string): string | null {
  const lines = content.split(/\r?\n/);
  const hostLine = new RegExp(`^${host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:\\s*$`);
  let inBlock = false;
  let best: { indent: number; token: string } | null = null;
  for (const line of lines) {
    if (!inBlock) {
      if (hostLine.test(line)) {
        inBlock = true;
      }
      continue;
    }
    // A non-empty line at column 0 starts the next host block — we're done.
    if (line !== "" && !/^\s/.test(line)) {
      break;
    }
    const match = line.match(/^(\s+)oauth_token:\s*(.+?)\s*$/);
    if (match) {
      const indent = match[1]!.length;
      const token = match[2]!.replace(/^["']|["']$/g, "");
      if (best === null || indent < best.indent) {
        best = { indent, token };
      }
    }
  }
  return best?.token ?? null;
}

/** gh's config dir: $GH_CONFIG_DIR, else $XDG_CONFIG_HOME/gh, else ~/.config/gh. */
function ghConfigDir(): string {
  const explicit = process.env["GH_CONFIG_DIR"];
  if (explicit) {
    return explicit;
  }
  const xdg = process.env["XDG_CONFIG_HOME"];
  const base = xdg && xdg !== "" ? xdg : path.join(os.homedir(), ".config");
  return path.join(base, "gh");
}

function oauthTokenFromHostsFile(host: string): string | null {
  try {
    const content = fs.readFileSync(path.join(ghConfigDir(), "hosts.yml"), "utf8");
    // go-gh keys the file by the NORMALIZED host (tenancy subdomains collapse).
    return oauthTokenFromHostsYml(content, normalizeGithubHost(host));
  } catch {
    // No file / unreadable → no token from here.
    return null;
  }
}

/** Last-resort token via `gh auth token` — the ONLY gh shell-out, and only for
 *  the credential (never data). Reads from the OS keyring gh uses by default on
 *  macOS. gh absent / not logged in → null. Fixed argv (no shell), host is a
 *  parsed remote domain passed as one argument. */
function githubTokenFromGh(host: string): Promise<string | null> {
  return new Promise((resolve) => {
    // go-gh resolves the binary via GH_PATH before falling back to PATH.
    const ghExe = process.env["GH_PATH"] || "gh";
    execFile(
      ghExe,
      ["auth", "token", "--secure-storage", "--hostname", host],
      { timeout: 5000 },
      (error, stdout) => {
        if (error) {
          resolve(null);
          return;
        }
        const token = stdout.trim();
        resolve(token || null);
      },
    );
  });
}

/** Which of go-gh's three discovery paths produced the token, or null when none
 *  did — the actual debugging value (the about tab surfaces it; the token
 *  itself is never shown). */
export type GithubTokenSource = "env" | "hosts.yml" | "gh" | null;

interface GithubTokenResolution {
  token: string | null;
  source: GithubTokenSource;
}

/** The single walk of go-gh's order (env → hosts.yml → gh), carrying BOTH the
 *  token and which path won so the two public entry points below can't drift.
 *  The `gh` shell-out fires only when both synchronous sources miss. */
async function resolveGithubTokenWithSource(host: string): Promise<GithubTokenResolution> {
  const envToken = githubTokenFromEnv(host);
  if (envToken) {
    return { token: envToken, source: "env" };
  }
  const fileToken = oauthTokenFromHostsFile(host);
  if (fileToken) {
    return { token: fileToken, source: "hosts.yml" };
  }
  const ghToken = await githubTokenFromGh(host);
  if (ghToken) {
    return { token: ghToken, source: "gh" };
  }
  return { token: null, source: null };
}

/** Resolve a GitHub token for `host`, go-gh's order: env → hosts.yml → gh. */
export async function resolveGithubToken(host: string): Promise<string | null> {
  return (await resolveGithubTokenWithSource(host)).token;
}

/** Which discovery path won (or null) — presence + source without the token,
 *  for diagnostics. Same order and short-circuiting as resolveGithubToken. */
export async function resolveGithubTokenSource(host: string): Promise<GithubTokenSource> {
  return (await resolveGithubTokenWithSource(host)).source;
}

// ── the GraphQL query ───────────────────────────────────────────────────────

/**
 * Build the aliased multi-branch PR query (lazygit's fetchPullRequestsQuery):
 * one `a<n>` sub-query per branch, each fetching the few most-recent PRs with
 * that head ref (multiple forks can share a head name; the map filters by owner).
 */
export function buildPullRequestsQuery(
  branchNames: readonly string[],
  owner: string,
  repo: string,
): { query: string; variables: Record<string, string> } {
  const variables: Record<string, string> = { owner, repo };
  const varDecls = ["$owner: String!", "$repo: String!"];
  const subQueries: string[] = [];
  branchNames.forEach((branch, index) => {
    const alias = `a${index + 1}`;
    const varName = `branch${index + 1}`;
    variables[varName] = branch;
    varDecls.push(`$${varName}: String!`);
    subQueries.push(
      `${alias}: pullRequests(first: 5, headRefName: $${varName}, orderBy: {field: CREATED_AT, direction: DESC}) {
      edges { node { headRefName state number url isDraft headRepositoryOwner { login }
        commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } } }
    }`,
    );
  });
  const query = `query(${varDecls.join(", ")}) {
  repository(owner: $owner, name: $repo) {
    ${subQueries.join("\n    ")}
  }
}`;
  return { query, variables };
}

interface RawNode {
  headRefName?: string;
  state?: string;
  number?: number;
  url?: string;
  isDraft?: boolean;
  headRepositoryOwner?: { login?: string };
  commits?: { nodes?: Array<{ commit?: { statusCheckRollup?: { state?: string } | null } }> };
}

/** GitHub's StatusState → the badge's three outcomes; anything unknown (or a
 *  null rollup, which is what a repo with no CI returns) reports none, so an
 *  absent pipeline never renders as a pass. */
function parseChecks(node: RawNode): CheckState | undefined {
  const state = node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state;
  switch (state) {
    case "SUCCESS":
      return "SUCCESS";
    case "FAILURE":
    case "ERROR":
      return "FAILURE";
    case "PENDING":
    case "EXPECTED":
      return "PENDING";
    default:
      return undefined;
  }
}

/** Extract PRs from a GraphQL response, normalising draft state (isDraft +
 *  non-closed → DRAFT, matching lazygit). Tolerant of missing fields — a
 *  malformed/partial response yields whatever parsed cleanly. */
export function parsePullRequestsResponse(json: unknown): GithubPullRequest[] {
  const repository = (json as { data?: { repository?: Record<string, unknown> } })?.data
    ?.repository;
  if (!repository || typeof repository !== "object") {
    return [];
  }
  const prs: GithubPullRequest[] = [];
  for (const value of Object.values(repository)) {
    const edges = (value as { edges?: Array<{ node?: RawNode }> })?.edges;
    if (!Array.isArray(edges)) {
      continue;
    }
    for (const edge of edges) {
      const node = edge?.node;
      if (!node || typeof node.headRefName !== "string" || typeof node.url !== "string") {
        continue;
      }
      // GitHub's enum is OPEN/CLOSED/MERGED; anything unexpected (or missing)
      // clamps to OPEN so downstream consumers stay total (prColor has no
      // default arm). DRAFT is synthesized from isDraft, as lazygit does.
      const known = node.state === "CLOSED" || node.state === "MERGED" || node.state === "OPEN";
      const rawState: PullRequestState = known ? (node.state as PullRequestState) : "OPEN";
      const state: PullRequestState = node.isDraft && rawState !== "CLOSED" ? "DRAFT" : rawState;
      prs.push({
        headRefName: node.headRefName,
        number: typeof node.number === "number" ? node.number : 0,
        state,
        url: node.url,
        ownerLogin: node.headRepositoryOwner?.login ?? "",
        checks: parseChecks(node),
      });
    }
  }
  return prs;
}

/**
 * Fetch recent PRs for the given branch (remote-side) names. Throws on network
 * failure, timeout, or a non-OK response so the caller can degrade quietly; an
 * empty branch list short-circuits to no request.
 */
export async function fetchPullRequests(
  serviceInfo: ServiceInfo,
  branchNames: readonly string[],
  token: string,
  options?: { timeoutMs?: number; endpoint?: string },
): Promise<GithubPullRequest[]> {
  if (branchNames.length === 0) {
    return [];
  }
  const { query, variables } = buildPullRequestsQuery(
    branchNames.slice(0, MAX_BRANCHES),
    serviceInfo.owner,
    serviceInfo.repo,
  );
  const endpoint = options?.endpoint ?? graphQLEndpoint(serviceInfo.webDomain);
  const controller = new AbortController();
  // Bound the request: auxiliary data must never leave the refresh hanging.
  const timer = setTimeout(() => controller.abort(), options?.timeoutMs ?? 10_000);
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { Authorization: `token ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`GitHub GraphQL query failed: ${response.status}`);
    }
    return parsePullRequestsResponse(await response.json());
  } finally {
    clearTimeout(timer);
  }
}

// ── mapping PRs onto local branches ─────────────────────────────────────────

/** remote NAME → its owner login (lowercased), for tracking-branch matching. */
function remoteOwners(
  remotes: readonly Remote[],
  services?: Record<string, string>,
): Map<string, string> {
  const map = new Map<string, string>();
  for (const remote of remotes) {
    const url = remote.urls[0];
    if (!url) {
      continue;
    }
    const owner = resolveService(url, services)?.owner;
    if (owner) {
      map.set(remote.name, owner.toLowerCase());
    }
  }
  return map;
}

/**
 * Map each local branch to its PR (port of GenerateGithubPullRequestMap). A PR
 * is keyed by (head-repo owner, head branch name); a branch matches when its
 * upstream remote's owner and its upstream branch name line up — so a fork's
 * PR is attributed to the right branch even when names collide.
 */
export function buildPullRequestMap(
  prs: readonly GithubPullRequest[],
  branches: readonly Branch[],
  remotes: readonly Remote[],
  services?: Record<string, string>,
): Map<string, GithubPullRequest> {
  const result = new Map<string, GithubPullRequest>();
  if (prs.length === 0) {
    return result;
  }
  const owners = remoteOwners(remotes, services);
  // Newest-first from the API, so the first PR seen per key is the relevant one.
  const prByKey = new Map<string, GithubPullRequest>();
  for (const pr of prs) {
    const key = `${pr.ownerLogin.toLowerCase()} ${pr.headRefName}`;
    if (!prByKey.has(key)) {
      prByKey.set(key, pr);
    }
  }
  for (const branch of branches) {
    if (!branch.upstream) {
      continue;
    }
    const slash = branch.upstream.indexOf("/");
    if (slash === -1) {
      continue;
    }
    const remoteName = branch.upstream.slice(0, slash);
    const upstreamBranch = branch.upstream.slice(slash + 1);
    // The upstream remote is normally a name; fall back to parsing it as a URL
    // (lazygit does the same), harmless when it isn't one.
    const owner =
      owners.get(remoteName) ?? resolveService(remoteName, services)?.owner?.toLowerCase();
    if (!owner) {
      continue;
    }
    const pr = prByKey.get(`${owner} ${upstreamBranch}`);
    if (pr) {
      result.set(branch.name, pr);
    }
  }
  return result;
}

/** Whether a PR marker should show for this branch: always for feature
 *  branches; for main/master only while open or draft (a closed/merged PR
 *  there is treated as noise). */
export function shouldShowPr(pr: GithubPullRequest, branchName: string): boolean {
  if (!MAIN_BRANCHES.includes(branchName)) {
    return true;
  }
  return pr.state !== "CLOSED" && pr.state !== "MERGED";
}
