import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { branchCommitHashes, detectBaseBranch, loadBranches, readPushTarget } from "./branches";
import { forceCheckoutBranch, renameBranch } from "./mutations";

let root: string;
const git = (args: string) => execSync(`git ${args}`, { cwd: root, encoding: "utf8" });

function commit(subject: string) {
  fs.appendFileSync(path.join(root, "f.txt"), `${subject}\n`);
  git("add -A");
  git(`commit -qm "${subject}"`);
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "stage-branches-test-"));
  git("init -q -b main");
  git("config user.email t@t");
  git("config user.name t");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

test("exactly the checked-out branch is head, and nothing is detached", async () => {
  commit("base");
  git("branch other");

  const branches = await loadBranches(root);

  expect(branches.filter((branch) => branch.isHead).map((branch) => branch.name)).toEqual(["main"]);
  expect(branches.every((branch) => branch.detached === undefined)).toBe(true);
});

test("a detached HEAD gets a synthetic row first, labelled with the short sha", async () => {
  commit("base");
  const short = git("rev-parse --short HEAD").trim();
  git("checkout -q --detach HEAD");

  const branches = await loadBranches(root);

  expect(branches[0]).toMatchObject({ name: short, isHead: true, detached: true });
  // The real branches are still listed, none of them claiming to be HEAD.
  expect(branches.slice(1).map((branch) => branch.name)).toEqual(["main"]);
  expect(branches.slice(1).every((branch) => !branch.isHead)).toBe(true);
});

test("detached at a tag is labelled with the tag, as git labels it itself", async () => {
  commit("base");
  git("tag v1.0");
  git("checkout -q --detach v1.0");

  expect((await loadBranches(root))[0]?.name).toBe("v1.0");
});

test("an unborn HEAD in a fresh repo yields its branch as an unborn head row", async () => {
  // for-each-ref lists nothing (the ref has no commit), but HEAD is on a
  // branch — symbolic-ref names it. Without the stand-in a fresh repo shows
  // no current branch at all.
  const branches = await loadBranches(root);

  expect(branches).toEqual([{ name: "main", isHead: true, unborn: true, date: "" }]);
});

test("an orphan branch alongside real branches is head and NOT detached", async () => {
  // The case a bare "no ref reported HEAD" test gets wrong: for-each-ref lists
  // main with no "*", because HEAD is on `empty` — a branch with no commit yet,
  // not a detached HEAD.
  commit("base");
  git("checkout -q --orphan empty");

  const branches = await loadBranches(root);

  expect(branches[0]).toMatchObject({ name: "empty", isHead: true, unborn: true });
  expect(branches.some((branch) => branch.detached)).toBe(false);
  expect(branches.slice(1)).toMatchObject([{ name: "main", isHead: false }]);
});

test("renaming an unborn branch works — git special-cases the checked-out one", async () => {
  // The reason the rename action stays ENABLED on the unborn row: `git branch
  // -m old new` succeeds for the current branch even before its first commit
  // (it rewrites the HEAD symref), unlike every other ref-less rename.
  commit("base");
  git("checkout -q --orphan draft");

  await renameBranch(root, "draft", "renamed");

  expect((await loadBranches(root))[0]).toMatchObject({ name: "renamed", unborn: true });
});

test("forceCheckoutBranch switches branch AND discards local changes git would refuse", async () => {
  commit("base");
  git("branch other");
  // Dirty a tracked file: a plain `git checkout other` would refuse ("your
  // local changes would be overwritten"); --force is the whole point.
  fs.writeFileSync(path.join(root, "f.txt"), "uncommitted edit\n");

  await forceCheckoutBranch(root, "other");

  expect(git("branch --show-current").trim()).toBe("other");
  // The dirty change is gone — the worktree matches other's committed content.
  expect(git("status --porcelain").trim()).toBe("");
  expect(fs.readFileSync(path.join(root, "f.txt"), "utf8")).toBe("base\n");
});

describe("detectBaseBranch (lazygit's main-branch heuristic)", () => {
  test("a remote-tracking origin/main with no local main resolves to the remote ref", async () => {
    const remote = fs.mkdtempSync(path.join(os.tmpdir(), "stage-base-remote-"));
    execSync("git init -q -b main --bare", { cwd: remote });
    commit("base");
    git(`remote add origin ${JSON.stringify(remote)}`);
    git("push -q -u origin main");
    git("checkout -qb feature");
    git("branch -D main"); // only refs/remotes/origin/main remains for "main"

    // "master" resolves to nothing; "main" falls to the origin-verify form.
    expect(await detectBaseBranch(root)).toBe("refs/remotes/origin/main");
    fs.rmSync(remote, { recursive: true, force: true });
  });

  test("a purely-local master (no main anywhere) resolves to refs/heads/master", async () => {
    // Rename the unborn main to master so no refs/heads/main exists — otherwise
    // for-each-ref, which sorts refs/heads/main before refs/heads/master, would
    // return main instead.
    git("branch -m main master");
    commit("base");
    expect(await detectBaseBranch(root)).toBe("refs/heads/master");
  });

  test("no main/master anywhere → null", async () => {
    git("branch -m main trunk");
    commit("base");
    expect(await detectBaseBranch(root)).toBeNull();
  });

  test("resolves a candidate through its upstream when the local branch tracks a remote", async () => {
    const remote = fs.mkdtempSync(path.join(os.tmpdir(), "stage-base-remote-"));
    execSync("git init -q -b trunk --bare", { cwd: remote });
    commit("base");
    git(`remote add origin ${JSON.stringify(remote)}`);
    git("push -q origin main:trunk"); // remote branch is 'trunk', not 'main'
    git("fetch -q origin");
    git("branch --set-upstream-to=origin/trunk main");
    git("checkout -qb feature");

    // origin/main does NOT exist, so this ref can only come from main@{u} —
    // pinning the upstream-resolution form specifically.
    expect(await detectBaseBranch(root)).toBe("refs/remotes/origin/trunk");
    fs.rmSync(remote, { recursive: true, force: true });
  });
});

test("a paused rebase reports its detached HEAD", async () => {
  commit("base");
  git("checkout -qb feature");
  commit("feature work");
  git("checkout -q main");
  commit("conflicting work");
  // The replay conflicts and pauses, which is what detaches HEAD — the state
  // being documented here. git prints its conflict hints to stderr regardless.
  try {
    git("rebase main feature 2>/dev/null");
  } catch {
    // Expected: a conflicted rebase exits nonzero and stays paused.
  }

  expect((await loadBranches(root))[0]?.detached).toBe(true);
});

describe("branchCommitHashes", () => {
  const byString = (a: string, b: string) => (a < b ? -1 : 1);

  test("feature branch ahead of main: the set is exactly its extra commits", async () => {
    commit("base");
    const baseSha = git("rev-parse HEAD").trim();
    git("checkout -qb feature");
    commit("one");
    const oneSha = git("rev-parse HEAD").trim();
    commit("two");
    const twoSha = git("rev-parse HEAD").trim();

    const result = await branchCommitHashes(root);
    expect(result).not.toBeNull();
    expect(result!.base).toBe("main");
    expect([...result!.hashes].sort(byString)).toEqual([oneSha, twoSha].sort(byString));
    expect(result!.hashes.has(baseSha)).toBe(false);
  });

  test("on main itself: a base resolves but nothing is ahead — an EMPTY set", async () => {
    commit("base");
    const result = await branchCommitHashes(root);
    expect(result).not.toBeNull();
    expect(result!.base).toBe("main");
    expect(result!.hashes.size).toBe(0);
  });

  test("no main/master anywhere yields null (distinct from the empty set)", async () => {
    commit("base");
    git("branch -m trunk"); // no base candidate remains
    expect(await branchCommitHashes(root)).toBeNull();
  });
});

describe("sort order (lazygit's `s` menu)", () => {
  /** Committer dates are SECOND-granular and ties fall back to refname, so
   *  each commit gets its own explicit timestamp. alpha (oldest), zulu, mid —
   *  checked out in that order, so date, alphabetical and recency each give a
   *  different list. */
  function commitAt(subject: string, when: string) {
    fs.appendFileSync(path.join(root, "f.txt"), `${subject}\n`);
    git("add -A");
    execSync(`git commit -qm "${subject}"`, {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when },
    });
  }

  function seedThree() {
    commitAt("base", "2026-01-01T00:00:00Z");
    git("checkout -qb alpha");
    commitAt("alpha work", "2026-01-02T00:00:00Z");
    git("checkout -qb zulu");
    commitAt("zulu work", "2026-01-03T00:00:00Z");
    git("checkout -qb mid");
    commitAt("mid work", "2026-01-04T00:00:00Z");
    git("checkout -q alpha"); // most recent checkout
  }

  test("date is newest commit first", async () => {
    seedThree();
    const names = (await loadBranches(root, "date")).map((branch) => branch.name);
    expect(names).toEqual(["mid", "zulu", "alpha", "main"]);
  });

  test("alphabetical is refname order", async () => {
    seedThree();
    const names = (await loadBranches(root, "alphabetical")).map((branch) => branch.name);
    expect(names).toEqual(["alpha", "main", "mid", "zulu"]);
  });

  test("recency is last-checked-out first", async () => {
    seedThree();
    const names = (await loadBranches(root, "recency")).map((branch) => branch.name);
    // alpha was checked out last, then mid, zulu, alpha, main — the reflog's
    // checkout targets, newest first, deduped.
    expect(names).toEqual(["alpha", "mid", "zulu", "main"]);
  });

  test("recency puts branches the reflog never names last, alphabetically", async () => {
    seedThree();
    // Created without checking out: no reflog entry can mention them.
    git("branch never-visited-b main");
    git("branch never-visited-a main");
    const names = (await loadBranches(root, "recency")).map((branch) => branch.name);
    expect(names.slice(-2)).toEqual(["never-visited-a", "never-visited-b"]);
  });

  test("default is date — the order every other caller already got", async () => {
    seedThree();
    expect((await loadBranches(root)).map((branch) => branch.name)).toEqual(
      (await loadBranches(root, "date")).map((branch) => branch.name),
    );
  });
});

describe("readPushTarget", () => {
  let bare: string;

  const seedRemote = (name: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `stage-pt-${name}-`));
    execSync(`git init -q -b main --bare ${JSON.stringify(dir)}`);
    git(`remote add ${name} ${JSON.stringify(dir)}`);
    return dir;
  };

  beforeEach(() => {
    commit("base");
    bare = seedRemote("origin");
    git("push -q -u origin main");
  });

  afterEach(() => {
    fs.rmSync(bare, { recursive: true, force: true });
  });

  test("resolves the plain upstream, ref present", async () => {
    const target = await readPushTarget(root, "main");
    expect(target).toEqual({
      remote: "origin",
      remoteBranch: "main",
      trackingRefExists: true,
      behind: 0,
    });
  });

  test("keeps naming the tracked branch when it differs from the local name", async () => {
    // push.default=simple REFUSES this shape, so %(push) is empty and the
    // upstream fallback is the only thing that names a destination at all.
    git("push -q --set-upstream origin refs/heads/main:feature/thing");
    const target = await readPushTarget(root, "main");
    expect(target?.remote).toBe("origin");
    expect(target?.remoteBranch).toBe("feature/thing");
  });

  test("follows pushRemote over the upstream (triangular)", async () => {
    const fork = seedRemote("fork");
    git("push -q fork main");
    git("config branch.main.pushRemote fork");
    git("config push.default current");

    const target = await readPushTarget(root, "main");
    expect(target?.remote).toBe("fork");
    expect(target?.remoteBranch).toBe("main");
    fs.rmSync(fork, { recursive: true, force: true });
  });

  test("reports a deleted tracking ref as absent, so no lease is attempted", async () => {
    git("update-ref -d refs/remotes/origin/main");
    const target = await readPushTarget(root, "main");
    expect(target?.trackingRefExists).toBe(false);
  });

  test("finds the branch even when a tag shares its name", async () => {
    // %(refname:short) disambiguates to "heads/main" here; matching on the full
    // refname is what keeps the row findable.
    git("tag main");
    const target = await readPushTarget(root, "main");
    expect(target?.remote).toBe("origin");
    expect(target?.trackingRefExists).toBe(true);
  });

  test("counts behind against the ref it will push to", async () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "stage-pt-work-"));
    execSync(`git clone -q ${JSON.stringify(bare)} ${JSON.stringify(work)}`);
    execSync("git -c user.email=o@o -c user.name=o commit -q --allow-empty -m theirs", {
      cwd: work,
    });
    execSync("git push -q", { cwd: work });
    fs.rmSync(work, { recursive: true, force: true });

    expect((await readPushTarget(root, "main"))?.behind).toBe(0); // not fetched yet
    git("fetch -q origin");
    expect((await readPushTarget(root, "main"))?.behind).toBe(1);
  });

  test("a branch with no upstream resolves nothing", async () => {
    git("checkout -qb solo");
    expect(await readPushTarget(root, "solo")).toBeNull();
  });
});
