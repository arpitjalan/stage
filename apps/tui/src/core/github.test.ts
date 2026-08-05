import { afterEach, describe, expect, test } from "bun:test";
import {
  buildPullRequestMap,
  buildPullRequestsQuery,
  fetchPullRequests,
  type GithubPullRequest,
  githubTokenFromEnv,
  graphQLEndpoint,
  oauthTokenFromHostsYml,
  parsePullRequestsResponse,
  resolveGithubTokenSource,
  shouldShowPr,
} from "./github";
import { resolveService } from "./hostingService";
import type { Branch, Remote } from "./types";

const ENV_KEYS = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "STAGE_GITHUB_GRAPHQL_ENDPOINT",
];
const savedEnv: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) {
  savedEnv[key] = process.env[key];
}
afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = savedEnv[key];
    }
  }
});
function clearTokenEnv() {
  for (const key of ENV_KEYS) {
    delete process.env[key];
  }
}

describe("githubTokenFromEnv", () => {
  test("github.com prefers GH_TOKEN over GITHUB_TOKEN", () => {
    clearTokenEnv();
    process.env["GITHUB_TOKEN"] = "gh_lower";
    process.env["GH_TOKEN"] = "gh_upper";
    expect(githubTokenFromEnv("github.com")).toBe("gh_upper");
    delete process.env["GH_TOKEN"];
    expect(githubTokenFromEnv("github.com")).toBe("gh_lower");
  });

  test("subdomain normalizes to github.com", () => {
    clearTokenEnv();
    process.env["GH_TOKEN"] = "t";
    expect(githubTokenFromEnv("api.github.com")).toBe("t");
  });

  test("enterprise SERVER host uses the *_ENTERPRISE_TOKEN pair, not GH_TOKEN", () => {
    clearTokenEnv();
    process.env["GH_TOKEN"] = "dotcom";
    expect(githubTokenFromEnv("git.acme.com")).toBeNull();
    process.env["GH_ENTERPRISE_TOKEN"] = "ent";
    expect(githubTokenFromEnv("git.acme.com")).toBe("ent");
  });

  test("tenancy (*.ghe.com) and github.localhost are dotcom-style (GH_TOKEN)", () => {
    clearTokenEnv();
    process.env["GH_TOKEN"] = "dotcom";
    // go-gh treats these as github.com for token selection, NOT enterprise.
    expect(githubTokenFromEnv("acme.ghe.com")).toBe("dotcom");
    expect(githubTokenFromEnv("sub.acme.ghe.com")).toBe("dotcom");
    expect(githubTokenFromEnv("github.localhost")).toBe("dotcom");
  });

  test("no env → null", () => {
    clearTokenEnv();
    expect(githubTokenFromEnv("github.com")).toBeNull();
  });
});

describe("resolveGithubTokenSource", () => {
  test("an env token short-circuits to 'env' (no hosts.yml/gh probe)", async () => {
    clearTokenEnv();
    process.env["GH_TOKEN"] = "t";
    // env wins first in go-gh's order, so this never touches the filesystem or
    // spawns gh — hermetic without pinning either.
    expect(await resolveGithubTokenSource("github.com")).toBe("env");
  });
});

describe("oauthTokenFromHostsYml", () => {
  const content = `github.com:
    users:
        monalisa:
            oauth_token: gho_NESTED
    git_protocol: https
    user: monalisa
    oauth_token: gho_HOST
enterprise.example.com:
    oauth_token: ghe_TOKEN
`;

  test("takes the shallowest (host-level) oauth_token, not the nested one", () => {
    expect(oauthTokenFromHostsYml(content, "github.com")).toBe("gho_HOST");
  });

  test("reads a second host block", () => {
    expect(oauthTokenFromHostsYml(content, "enterprise.example.com")).toBe("ghe_TOKEN");
  });

  test("missing host → null", () => {
    expect(oauthTokenFromHostsYml(content, "gitlab.com")).toBeNull();
  });

  test("strips surrounding quotes", () => {
    expect(oauthTokenFromHostsYml('github.com:\n    oauth_token: "gho_Q"\n', "github.com")).toBe(
      "gho_Q",
    );
  });

  test("host present but no token in its block → null", () => {
    expect(oauthTokenFromHostsYml("github.com:\n    user: bob\n", "github.com")).toBeNull();
  });
});

describe("graphQLEndpoint", () => {
  test("github.com → api.github.com", () => {
    delete process.env["STAGE_GITHUB_GRAPHQL_ENDPOINT"];
    expect(graphQLEndpoint("github.com")).toBe("https://api.github.com/graphql");
  });

  test("enterprise host → /api/graphql on the web host", () => {
    delete process.env["STAGE_GITHUB_GRAPHQL_ENDPOINT"];
    expect(graphQLEndpoint("git.acme.com")).toBe("https://git.acme.com/api/graphql");
  });

  test("env override wins (test seam)", () => {
    process.env["STAGE_GITHUB_GRAPHQL_ENDPOINT"] = "http://localhost:9999/gql";
    expect(graphQLEndpoint("github.com")).toBe("http://localhost:9999/gql");
  });
});

describe("buildPullRequestsQuery", () => {
  test("one aliased sub-query per branch, owner/repo variables", () => {
    const { query, variables } = buildPullRequestsQuery(["main", "feat"], "acme", "app");
    expect(variables).toEqual({ owner: "acme", repo: "app", branch1: "main", branch2: "feat" });
    expect(query).toContain("a1: pullRequests(first: 5, headRefName: $branch1");
    expect(query).toContain("a2: pullRequests(first: 5, headRefName: $branch2");
    expect(query).toContain("repository(owner: $owner, name: $repo)");
  });

  // The badge dies silently without this selection — the API simply stops
  // sending the rollup — and every fixture in the suite answers a canned body
  // without reading the query, so nothing else would notice.
  test("asks for the CI rollup of the PR head commit", () => {
    const { query } = buildPullRequestsQuery(["main"], "acme", "app");
    expect(query).toContain("commits(last: 1)");
    expect(query).toContain("statusCheckRollup { state }");
  });
});

describe("check rollup parsing", () => {
  const withRollup = (rollup: unknown) => ({
    data: {
      repository: {
        a1: {
          edges: [
            {
              node: {
                headRefName: "feat",
                state: "OPEN",
                number: 1,
                url: "https://github.com/acme/app/pull/1",
                headRepositoryOwner: { login: "acme" },
                commits: { nodes: [{ commit: { statusCheckRollup: rollup } }] },
              },
            },
          ],
        },
      },
    },
  });
  const checksOf = (rollup: unknown) => parsePullRequestsResponse(withRollup(rollup))[0]?.checks;

  test("maps every StatusState the API can send", () => {
    expect(checksOf({ state: "SUCCESS" })).toBe("SUCCESS");
    expect(checksOf({ state: "FAILURE" })).toBe("FAILURE");
    // ERROR is what an external status context (Buildkite, Jenkins) reports on
    // a failed build, so folding it into FAILURE is what makes those repos work.
    expect(checksOf({ state: "ERROR" })).toBe("FAILURE");
    expect(checksOf({ state: "PENDING" })).toBe("PENDING");
    // A required check that has not reported yet.
    expect(checksOf({ state: "EXPECTED" })).toBe("PENDING");
  });

  test("absent is never passing", () => {
    expect(checksOf(null)).toBeUndefined(); // a repo with no CI
    expect(checksOf({ state: "WHAT" })).toBeUndefined();
    expect(checksOf({})).toBeUndefined();
    expect(
      parsePullRequestsResponse({
        data: {
          repository: {
            a1: {
              edges: [
                {
                  node: {
                    headRefName: "feat",
                    state: "OPEN",
                    number: 1,
                    url: "u",
                    headRepositoryOwner: { login: "acme" },
                  },
                },
              ],
            },
          },
        },
      })[0]?.checks,
    ).toBeUndefined(); // no `commits` key at all
  });
});

describe("parsePullRequestsResponse", () => {
  const body = (nodes: unknown[]) => ({
    data: { repository: { a1: { edges: nodes.map((node) => ({ node })) } } },
  });

  test("extracts fields and normalizes a draft", () => {
    const prs = parsePullRequestsResponse(
      body([
        {
          headRefName: "feat",
          state: "OPEN",
          number: 7,
          url: "https://github.com/o/r/pull/7",
          isDraft: true,
          headRepositoryOwner: { login: "Alice" },
        },
      ]),
    );
    expect(prs).toEqual([
      {
        headRefName: "feat",
        number: 7,
        state: "DRAFT",
        url: "https://github.com/o/r/pull/7",
        ownerLogin: "Alice",
      },
    ]);
  });

  test("a closed draft stays CLOSED", () => {
    const prs = parsePullRequestsResponse(
      body([{ headRefName: "x", state: "CLOSED", number: 1, url: "u", isDraft: true }]),
    );
    expect(prs[0]!.state).toBe("CLOSED");
  });

  test("skips nodes missing headRefName or url", () => {
    const prs = parsePullRequestsResponse(
      body([
        { state: "OPEN", url: "u" },
        { headRefName: "y", state: "OPEN" },
      ]),
    );
    expect(prs).toEqual([]);
  });

  test("null repository (bad query / no access) → []", () => {
    expect(parsePullRequestsResponse({ data: { repository: null } })).toEqual([]);
    expect(parsePullRequestsResponse({})).toEqual([]);
  });

  test("an unexpected/missing state clamps to OPEN (keeps prColor total)", () => {
    const prs = parsePullRequestsResponse(
      body([
        { headRefName: "a", state: "WEIRD", number: 1, url: "u" },
        { headRefName: "b", number: 2, url: "u2" },
      ]),
    );
    expect(prs.map((pr) => pr.state)).toEqual(["OPEN", "OPEN"]);
  });
});

describe("buildPullRequestMap (fork-aware owner+branch matching)", () => {
  const remotes: Remote[] = [
    { name: "origin", urls: ["git@github.com:me/repo.git"], pushUrls: [], branches: [] },
    { name: "upstream", urls: ["git@github.com:them/repo.git"], pushUrls: [], branches: [] },
  ];
  const branch = (name: string, upstream?: string): Branch => ({
    name,
    isHead: false,
    upstream,
    date: "",
  });
  const pr = (headRefName: string, ownerLogin: string, number: number): GithubPullRequest => ({
    headRefName,
    number,
    state: "OPEN",
    url: `https://github.com/${ownerLogin}/repo/pull/${number}`,
    ownerLogin,
  });

  test("matches each branch to its fork's PR by owner", () => {
    const map = buildPullRequestMap(
      [pr("feature", "me", 1), pr("other", "them", 2)],
      [branch("feature", "origin/feature"), branch("other", "upstream/other")],
      remotes,
    );
    expect(map.get("feature")?.number).toBe(1);
    expect(map.get("other")?.number).toBe(2);
  });

  test("a PR from a different owner does not match", () => {
    const map = buildPullRequestMap(
      [pr("feature", "someoneelse", 9)],
      [branch("feature", "origin/feature")],
      remotes,
    );
    expect(map.has("feature")).toBe(false);
  });

  test("branches with no upstream are skipped", () => {
    const map = buildPullRequestMap([pr("feature", "me", 1)], [branch("feature")], remotes);
    expect(map.size).toBe(0);
  });

  test("newest PR wins per (owner, branch) key", () => {
    // API order is newest-first; the first seen per key must win.
    const map = buildPullRequestMap(
      [pr("feature", "me", 5), pr("feature", "me", 3)],
      [branch("feature", "origin/feature")],
      remotes,
    );
    expect(map.get("feature")?.number).toBe(5);
  });
});

describe("shouldShowPr", () => {
  const pr = (state: GithubPullRequest["state"]): GithubPullRequest => ({
    headRefName: "x",
    number: 1,
    state,
    url: "u",
    ownerLogin: "o",
  });

  test("feature branches show any state", () => {
    for (const state of ["OPEN", "CLOSED", "MERGED", "DRAFT"] as const) {
      expect(shouldShowPr(pr(state), "feature/x")).toBe(true);
    }
  });

  test("main/master hide closed and merged", () => {
    expect(shouldShowPr(pr("OPEN"), "main")).toBe(true);
    expect(shouldShowPr(pr("DRAFT"), "master")).toBe(true);
    expect(shouldShowPr(pr("CLOSED"), "main")).toBe(false);
    expect(shouldShowPr(pr("MERGED"), "main")).toBe(false);
  });
});

describe("fetchPullRequests (real HTTP against a local server)", () => {
  const service = resolveService("git@github.com:acme/app.git")!;

  test("posts the query and parses the response", async () => {
    let received: { auth: string | null; body: unknown } | null = null;
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        received = { auth: req.headers.get("authorization"), body: await req.json() };
        return Response.json({
          data: {
            repository: {
              a1: {
                edges: [
                  {
                    node: {
                      headRefName: "feat",
                      state: "OPEN",
                      number: 4,
                      url: "https://github.com/acme/app/pull/4",
                      isDraft: false,
                      headRepositoryOwner: { login: "acme" },
                    },
                  },
                ],
              },
            },
          },
        });
      },
    });
    try {
      const prs = await fetchPullRequests(service, ["feat"], "tok_123", {
        endpoint: `http://localhost:${server.port}`,
      });
      expect(prs).toEqual([
        {
          headRefName: "feat",
          number: 4,
          state: "OPEN",
          url: "https://github.com/acme/app/pull/4",
          ownerLogin: "acme",
        },
      ]);
      expect(received!.auth).toBe("token tok_123");
      expect((received!.body as { variables: Record<string, string> }).variables).toMatchObject({
        owner: "acme",
        repo: "app",
        branch1: "feat",
      });
    } finally {
      void server.stop(true);
    }
  });

  test("empty branch list makes no request", async () => {
    const prs = await fetchPullRequests(service, [], "tok", {
      endpoint: "http://localhost:1/should-not-be-hit",
    });
    expect(prs).toEqual([]);
  });

  test("a non-OK response throws (caller degrades)", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () => new Response("nope", { status: 401 }),
    });
    try {
      let threw = false;
      try {
        await fetchPullRequests(service, ["feat"], "bad", {
          endpoint: `http://localhost:${server.port}`,
        });
      } catch {
        threw = true;
      }
      expect(threw).toBe(true);
    } finally {
      void server.stop(true);
    }
  });

  test("a slow server trips the timeout", async () => {
    const server = Bun.serve({
      port: 0,
      async fetch() {
        await Bun.sleep(200);
        return Response.json({ data: { repository: {} } });
      },
    });
    try {
      let threw = false;
      try {
        await fetchPullRequests(service, ["feat"], "tok", {
          endpoint: `http://localhost:${server.port}`,
          timeoutMs: 30,
        });
      } catch {
        threw = true;
      }
      expect(threw).toBe(true);
    } finally {
      void server.stop(true);
    }
  });
});
