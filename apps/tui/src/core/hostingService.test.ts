import { describe, expect, test } from "bun:test";
import {
  commitUrl,
  pullRequestCreateUrl,
  resolveOriginService,
  resolveService,
} from "./hostingService";

// The expected URLs are lazygit's own hosting_service_test.go oracle: the
// service definitions are ported verbatim, so its corpus validates the port.

describe("pullRequestCreateUrl — into default branch", () => {
  const cases: Array<{ name: string; remote: string; from: string; expected: string }> = [
    {
      name: "github ssh",
      remote: "git@github.com:peter/calculator.git",
      from: "feature/sum-operation",
      expected: "https://github.com/peter/calculator/compare/feature%2Fsum-operation?expand=1",
    },
    {
      name: "github ssh with extra slash",
      remote: "git@github.com:/peter/calculator.git",
      from: "feature/sum-operation",
      expected: "https://github.com/peter/calculator/compare/feature%2Fsum-operation?expand=1",
    },
    {
      name: "github https",
      remote: "https://github.com/peter/calculator.git",
      from: "feature/sum-operation",
      expected: "https://github.com/peter/calculator/compare/feature%2Fsum-operation?expand=1",
    },
    {
      name: "bitbucket ssh",
      remote: "git@bitbucket.org:johndoe/social_network.git",
      from: "feature/profile-page",
      expected:
        "https://bitbucket.org/johndoe/social_network/pull-requests/new?source=feature%2Fprofile-page&t=1",
    },
    {
      name: "bitbucket https with user",
      remote: "https://my_username@bitbucket.org/johndoe/social_network.git",
      from: "feature/events",
      expected:
        "https://bitbucket.org/johndoe/social_network/pull-requests/new?source=feature%2Fevents&t=1",
    },
    {
      name: "gitlab ssh",
      remote: "git@gitlab.com:peter/calculator.git",
      from: "feature/ui",
      expected:
        "https://gitlab.com/peter/calculator/-/merge_requests/new?merge_request%5Bsource_branch%5D=feature%2Fui",
    },
    {
      name: "gitlab nested group",
      remote: "git@gitlab.com:peter/public/calculator.git",
      from: "feature/ui",
      expected:
        "https://gitlab.com/peter/public/calculator/-/merge_requests/new?merge_request%5Bsource_branch%5D=feature%2Fui",
    },
    {
      name: "azuredevops ssh v3",
      remote: "git@ssh.dev.azure.com:v3/myorg/myproject/myrepo",
      from: "feature/new",
      expected:
        "https://dev.azure.com/myorg/myproject/_git/myrepo/pullrequestcreate?sourceRef=feature%2Fnew",
    },
    {
      name: "azuredevops https",
      remote: "https://myorg@dev.azure.com/myorg/myproject/_git/myrepo",
      from: "feature/new",
      expected:
        "https://dev.azure.com/myorg/myproject/_git/myrepo/pullrequestcreate?sourceRef=feature%2Fnew",
    },
    {
      name: "codeberg ssh",
      remote: "git@codeberg.org:owner/repo.git",
      from: "feature/x",
      expected: "https://codeberg.org/owner/repo/compare/feature%2Fx",
    },
  ];

  for (const { name, remote, from, expected } of cases) {
    test(name, () => {
      const service = resolveService(remote);
      expect(service).not.toBeNull();
      expect(pullRequestCreateUrl(service!, from)).toBe(expected);
    });
  }
});

describe("pullRequestCreateUrl — into target branch", () => {
  test("bitbucket", () => {
    const service = resolveService("git@bitbucket.org:johndoe/social_network.git");
    expect(
      pullRequestCreateUrl(service!, "feature/profile-page/avatar", "feature/profile-page"),
    ).toBe(
      "https://bitbucket.org/johndoe/social_network/pull-requests/new?source=feature%2Fprofile-page%2Favatar&dest=feature%2Fprofile-page&t=1",
    );
  });

  test("github", () => {
    const service = resolveService("git@github.com:peter/calculator.git");
    expect(pullRequestCreateUrl(service!, "feature/sum-operation", "feature/operations")).toBe(
      "https://github.com/peter/calculator/compare/feature%2Foperations...feature%2Fsum-operation?expand=1",
    );
  });

  test("gitlab", () => {
    const service = resolveService("git@gitlab.com:peter/calculator.git");
    expect(pullRequestCreateUrl(service!, "feature/commit-ui", "epic/ui")).toBe(
      "https://gitlab.com/peter/calculator/-/merge_requests/new?merge_request%5Bsource_branch%5D=feature%2Fcommit-ui&merge_request%5Btarget_branch%5D=epic%2Fui",
    );
  });

  test("azuredevops", () => {
    const service = resolveService("git@ssh.dev.azure.com:v3/myorg/myproject/myrepo");
    expect(pullRequestCreateUrl(service!, "feature/new", "dev")).toBe(
      "https://dev.azure.com/myorg/myproject/_git/myrepo/pullrequestcreate?sourceRef=feature%2Fnew&targetRef=dev",
    );
  });

  test("empty target behaves like default branch", () => {
    const service = resolveService("git@github.com:peter/calculator.git");
    expect(pullRequestCreateUrl(service!, "feature/x", "")).toBe(
      pullRequestCreateUrl(service!, "feature/x"),
    );
  });
});

describe("custom services config", () => {
  test("github on a bare git-domain alias", () => {
    const service = resolveService("github:peter/calculator.git", { github: "github:github.com" });
    expect(pullRequestCreateUrl(service!, "feature/sum-operation")).toBe(
      "https://github.com/peter/calculator/compare/feature%2Fsum-operation?expand=1",
    );
  });

  test("gitlab on a bare git-domain alias", () => {
    const service = resolveService("gitlab:peter/calculator.git", { gitlab: "gitlab:gitlab.com" });
    expect(pullRequestCreateUrl(service!, "feature/ui")).toBe(
      "https://gitlab.com/peter/calculator/-/merge_requests/new?merge_request%5Bsource_branch%5D=feature%2Fui",
    );
  });

  test("self-hosted github at a custom domain", () => {
    const service = resolveService("git@git.acme.com:team/app.git", {
      "git.acme.com": "github:git.acme.com",
    });
    expect(service).not.toBeNull();
    expect(service!.provider).toBe("github");
    expect(pullRequestCreateUrl(service!, "wip")).toBe(
      "https://git.acme.com/team/app/compare/wip?expand=1",
    );
  });

  test("malformed value (no colon) is ignored — host stays unresolved", () => {
    expect(
      resolveService("git@git.acme.com:team/app.git", { "git.acme.com": "github" }),
    ).toBeNull();
  });

  test("unknown provider is ignored", () => {
    expect(
      resolveService("git@git.acme.com:team/app.git", { "git.acme.com": "gogs:git.acme.com" }),
    ).toBeNull();
  });
});

describe("commitUrl", () => {
  test("github", () => {
    const service = resolveService("git@github.com:peter/calculator.git");
    expect(commitUrl(service!, "abc123")).toBe("https://github.com/peter/calculator/commit/abc123");
  });

  test("gitlab", () => {
    const service = resolveService("git@gitlab.com:peter/calculator.git");
    expect(commitUrl(service!, "abc123")).toBe(
      "https://gitlab.com/peter/calculator/-/commit/abc123",
    );
  });
});

describe("less-common providers + custom-host shapes (regression guards)", () => {
  test("bitbucketServer over ssh (custom host)", () => {
    const service = resolveService("ssh://git@bitbucket.acme.com/PROJ/repo.git", {
      "bitbucket.acme.com": "bitbucketServer:bitbucket.acme.com",
    });
    expect(service).not.toBeNull();
    expect(service!.provider).toBe("bitbucketServer");
    expect(pullRequestCreateUrl(service!, "feature/x")).toBe(
      "https://bitbucket.acme.com/projects/PROJ/repos/repo/pull-requests?create&sourceBranch=feature%2Fx",
    );
  });

  test("bitbucketServer over https /scm/ (custom host)", () => {
    const service = resolveService("https://bitbucket.acme.com/scm/PROJ/repo.git", {
      "bitbucket.acme.com": "bitbucketServer:bitbucket.acme.com",
    });
    expect(pullRequestCreateUrl(service!, "feature/x", "main")).toBe(
      "https://bitbucket.acme.com/projects/PROJ/repos/repo/pull-requests?create&targetBranch=main&sourceBranch=feature%2Fx",
    );
  });

  test("custom webDomain carrying a port", () => {
    const service = resolveService("gitlab:peter/calculator.git", {
      gitlab: "gitlab:my.domain.test:1111",
    });
    expect(pullRequestCreateUrl(service!, "feature/ui")).toBe(
      "https://my.domain.test:1111/peter/calculator/-/merge_requests/new?merge_request%5Bsource_branch%5D=feature%2Fui",
    );
  });

  test("git domain and web domain differ (Enterprise)", () => {
    const service = resolveService("git@git.internal:team/app.git", {
      "git.internal": "github:ghe.example.com",
    });
    expect(service!.repoName).toBe("team/app");
    expect(pullRequestCreateUrl(service!, "wip")).toBe(
      "https://ghe.example.com/team/app/compare/wip?expand=1",
    );
  });

  test("ssh:// url with a non-git user falls through to the second default regex", () => {
    const service = resolveService("ssh://org-12345@github.com:peter/calculator.git");
    expect(service!.repoName).toBe("peter/calculator");
    expect(pullRequestCreateUrl(service!, "feature/x")).toBe(
      "https://github.com/peter/calculator/compare/feature%2Fx?expand=1",
    );
  });

  test("commitUrl for azuredevops", () => {
    const service = resolveService("git@ssh.dev.azure.com:v3/myorg/myproject/myrepo");
    expect(commitUrl(service!, "deadbeef")).toBe(
      "https://dev.azure.com/myorg/myproject/_git/myrepo/commit/deadbeef",
    );
  });

  test("empty webDomain in a custom service is rejected (host stays unresolved)", () => {
    expect(resolveService("github:owner/repo.git", { github: "github:" })).toBeNull();
  });

  test("domain matches a host but the url can't be parsed → null", () => {
    // "bitbucket.acme.com" matches the custom gitDomain, but the URL fits
    // neither bitbucketServer regex (no ssh://git@, no /scm/).
    expect(
      resolveService("git@bitbucket.acme.com:foo/bar.git", {
        "bitbucket.acme.com": "bitbucketServer:bitbucket.acme.com",
      }),
    ).toBeNull();
  });
});

describe("resolveOriginService", () => {
  const gh = (name: string) => ({ name, urls: ["git@github.com:owner/repo.git"] });

  test("prefers origin", () => {
    const result = resolveOriginService([gh("upstream"), gh("origin")]);
    expect(result.ok && result.service.repoName).toBe("owner/repo");
  });

  test("uses the sole remote when there is no origin", () => {
    const result = resolveOriginService([gh("fork")]);
    expect(result.ok).toBe(true);
  });

  test("refuses to guess among several remotes with no origin", () => {
    const result = resolveOriginService([gh("a-mirror"), gh("upstream")]);
    expect(result).toEqual({ ok: false, reason: "no-remote" });
  });

  test("no remotes → no-remote", () => {
    expect(resolveOriginService([])).toEqual({ ok: false, reason: "no-remote" });
  });

  test("origin on an unsupported host → unsupported", () => {
    expect(
      resolveOriginService([{ name: "origin", urls: ["git@example.com:owner/repo.git"] }]),
    ).toEqual({ ok: false, reason: "unsupported" });
  });
});

describe("resolveService — repoName + non-matches", () => {
  test("repoName for owner/repo host", () => {
    expect(resolveService("git@github.com:peter/calculator.git")!.repoName).toBe(
      "peter/calculator",
    );
  });

  test("repoName for azuredevops (three segments)", () => {
    expect(resolveService("git@ssh.dev.azure.com:v3/myorg/myproject/myrepo")!.repoName).toBe(
      "myorg/myproject/myrepo",
    );
  });

  test("unsupported host is null", () => {
    expect(resolveService("git@example.com:owner/repo.git")).toBeNull();
  });

  test("owner/repo/webDomain populated for the GraphQL query", () => {
    const service = resolveService("git@github.com:peter/calculator.git")!;
    expect(service.owner).toBe("peter");
    expect(service.repo).toBe("calculator");
    expect(service.webDomain).toBe("github.com");
  });

  test("owner empty for azuredevops (org/project-shaped, no owner capture)", () => {
    const service = resolveService("git@ssh.dev.azure.com:v3/myorg/myproject/myrepo")!;
    // azuredevops captures org/project/repo, not owner — owner is what the
    // GitHub PR query would need, and it's absent (harmless: azdo isn't github).
    expect(service.owner).toBe("");
    expect(service.webDomain).toBe("dev.azure.com");
  });
});
