/**
 * TUI flow tests for GitHub PR status (feature 2). The GraphQL fetch runs for
 * REAL against a local Bun server (STAGE_GITHUB_GRAPHQL_ENDPOINT points at it),
 * with GH_TOKEN set so token resolution never shells to `gh` or hits the
 * network. No mocks — a real server, real fetch, real render.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { createFixtureRepo, launchApp, seedCommit, type AppHarness } from "./harness";

let harness: AppHarness | null = null;
let server: ReturnType<typeof Bun.serve> | null = null;
const savedEnv: Record<string, string | undefined> = {
  GH_TOKEN: process.env["GH_TOKEN"],
  STAGE_GITHUB_GRAPHQL_ENDPOINT: process.env["STAGE_GITHUB_GRAPHQL_ENDPOINT"],
  GH_CONFIG_DIR: process.env["GH_CONFIG_DIR"],
};

afterEach(async () => {
  await harness?.dispose();
  harness = null;
  void server?.stop(true);
  server = null;
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

/** Start a local GraphQL endpoint returning `nodes` as the PRs for alias a1,
 *  then point the app + a dummy token at it. */
function serveGraphQL(nodes: unknown[]) {
  server = Bun.serve({
    port: 0,
    fetch: () =>
      Response.json({ data: { repository: { a1: { edges: nodes.map((node) => ({ node })) } } } }),
  });
  process.env["GH_TOKEN"] = "test-token"; // env wins → no gh shell-out / network
  process.env["GH_CONFIG_DIR"] = "/nonexistent-stage-test"; // never read the real hosts.yml
  process.env["STAGE_GITHUB_GRAPHQL_ENDPOINT"] = `http://localhost:${server.port}`;
}

/** A repo on a github origin with a SINGLE tracking branch `wip` (checked out).
 *  main is deleted so `wip` is unambiguously the selected row — fixture commits
 *  tie on the same second, so ordering by position is nondeterministic. */
function seedGithubRepoWithWip() {
  const repo = createFixtureRepo();
  seedCommit(repo, "a.txt", "a\n", "initial commit");
  repo.git("remote add origin git@github.com:acme/app.git");
  repo.git("checkout -qb wip");
  seedCommit(repo, "b.txt", "b\n", "wip work");
  repo.git("branch -D main");
  repo.git("config branch.wip.remote origin");
  repo.git("config branch.wip.merge refs/heads/wip");
  return repo;
}

describe("GitHub PR status", () => {
  test("an open PR paints a marker on the branch row, and ctrl+y copies its url", async () => {
    serveGraphQL([
      {
        headRefName: "wip",
        state: "OPEN",
        number: 1,
        url: "https://github.com/acme/app/pull/1",
        isDraft: false,
        headRepositoryOwner: { login: "acme" },
      },
    ]);
    const repo = seedGithubRepoWithWip();
    harness = await launchApp(repo);
    await harness.waitForText("wip work");

    await harness.press("3"); // branches (wip is HEAD, row 0)
    // The marker appears once the background fetch resolves and the map lands.
    await harness.waitForText("●");
    expect(harness.screen()).toMatch(/●\s*wip/);

    // ctrl+y with a PR present copies the real PR url (feature 2 preference).
    await harness.press("y", { ctrl: true });
    await harness.waitForText("copied pr url");
  });

  const prWithRollup = (rollup: unknown) => ({
    headRefName: "wip",
    state: "OPEN",
    number: 1,
    url: "https://github.com/acme/app/pull/1",
    isDraft: false,
    headRepositoryOwner: { login: "acme" },
    commits: { nodes: [{ commit: { statusCheckRollup: rollup } }] },
  });

  test("a failing check rollup paints its own badge beside the PR marker", async () => {
    serveGraphQL([prWithRollup({ state: "FAILURE" })]);
    const repo = seedGithubRepoWithWip();
    harness = await launchApp(repo);
    await harness.waitForText("wip work");

    await harness.press("3");
    // `!`, not `✗`: the row's gone-upstream marker already owns that glyph.
    await harness.waitForText("!");
    expect(harness.screen()).toMatch(/●\s*!\s*wip/);
  });

  test("a passing rollup ticks, and a pending one does not claim either outcome", async () => {
    serveGraphQL([prWithRollup({ state: "SUCCESS" })]);
    const repo = seedGithubRepoWithWip();
    harness = await launchApp(repo);
    await harness.waitForText("wip work");
    await harness.press("3");
    await harness.waitForText("✓");
    expect(harness.screen()).toMatch(/●\s*✓\s*wip/);
    await harness.dispose();

    serveGraphQL([prWithRollup({ state: "PENDING" })]);
    const pendingRepo = seedGithubRepoWithWip();
    harness = await launchApp(pendingRepo);
    await harness.waitForText("wip work");
    await harness.press("3");
    await harness.waitForText("●");
    const screen = harness.screen();
    expect(screen).not.toContain("✓");
    expect(screen).not.toContain("!");
  });

  test("a repo with no CI renders no badge — absent is not passing", async () => {
    // GitHub returns a null rollup when nothing ran; a tick there would claim
    // a pipeline succeeded that never existed.
    serveGraphQL([prWithRollup(null)]);
    const repo = seedGithubRepoWithWip();
    harness = await launchApp(repo);
    await harness.waitForText("wip work");

    await harness.press("3");
    await harness.waitForText("●");
    expect(harness.screen()).not.toContain("✓");
    expect(harness.screen()).toMatch(/●\s*wip/);
  });

  test("G on a branch with no PR reports it (degrade: empty result)", async () => {
    serveGraphQL([]); // github + token, but the API returns no PRs
    const repo = seedGithubRepoWithWip();
    harness = await launchApp(repo);
    await harness.waitForText("wip work");

    await harness.press("3");
    await harness.press("G", { shift: true });
    await harness.waitForText("no PR for this branch");
    // No marker was painted.
    expect(harness.screen()).not.toContain("●");
  });
});
