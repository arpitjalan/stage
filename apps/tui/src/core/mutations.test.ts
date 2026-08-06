import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import { GitError } from "./gitRunner";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  abortOperation,
  addToIgnoreFile,
  canSkipOperation,
  checkoutCommitDetached,
  checkoutPreviousBranch,
  checkoutTag,
  cleanUntracked,
  commit as commitMutation,
  commitMessage,
  createTag,
  deleteTag,
  discardAllChanges,
  discardFile,
  discardUnstagedFile,
  discardUnstagedChanges,
  gitignorePattern,
  isBranchMerged,
  isForceableRejection,
  isPushRejection,
  mergeBranch,
  previewClean,
  pull,
  push,
  pushTag,
  pushesToCurrentByDefault,
  rebaseBranch,
  renameStash,
  revertCommit,
  setIdentity,
  setUpstream,
  skipOperation,
  stashPushMode,
  unsetUpstream,
  unstageAll,
  unstageFile,
} from "./mutations";
import { readRepoActivity } from "./repo";
import { loadStatus } from "./status";
import type { StatusEntry } from "./types";

let dir: string;
let root: string;
let remote: string;
const git = (args: string, cwd = root) => execSync(`git ${args}`, { cwd, encoding: "utf8" });

function commit(message: string, cwd = root) {
  fs.appendFileSync(path.join(cwd, "f.txt"), `${message}\n`);
  git("add -A", cwd);
  git(`commit -qm "${message}"`, cwd);
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "stage-mutations-test-"));
  root = path.join(dir, "work");
  remote = path.join(dir, "remote.git");
  fs.mkdirSync(root);
  // -b main: without it the bare remote's HEAD follows the machine's
  // init.defaultBranch (master on CI runners), and `git log HEAD` there
  // resolves a nonexistent ref after we push main.
  execSync(`git init -q -b main --bare ${JSON.stringify(remote)}`);
  git("init -q -b main");
  git("config user.email t@t");
  git("config user.name t");
  git(`remote add origin ${JSON.stringify(remote)}`);
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("push against a real remote", () => {
  test("first push publishes with upstream; remote receives the commit", async () => {
    commit("first");
    await push(root, "main", { mode: "publish", remote: "origin" });
    expect(git("log --format=%s -1", remote)).toContain("first");
  });

  test("publishing targets the NAMED remote, not a hardcoded origin", async () => {
    const other = path.join(dir, "other.git");
    execSync(`git init -q -b main --bare ${JSON.stringify(other)}`);
    git(`remote add fork ${JSON.stringify(other)}`);
    commit("first");

    await push(root, "main", { mode: "publish", remote: "fork" });

    expect(git("log --format=%s -1", other)).toContain("first");
    expect(git("rev-parse --abbrev-ref main@{u}").trim()).toBe("fork/main");
    // origin received nothing at all.
    expect(git('branch --format="%(refname:short)"', remote).trim()).toBe("");
  });

  test("publishing a branch that shares a name with a tag is unambiguous", async () => {
    commit("first");
    git("branch v2");
    git("tag v2");

    // A bare `v2` refspec is "src refspec v2 matches more than one" and the
    // branch cannot be published at all.
    await push(root, "v2", { mode: "publish", remote: "origin" });

    expect(git("rev-parse --abbrev-ref v2@{u}").trim()).toBe("origin/v2");
    expect(git("rev-parse --verify refs/heads/v2", remote).trim()).toBe(
      git("rev-parse --verify refs/heads/v2").trim(),
    );
  });

  test("a leading-dash remote name stays pushable", async () => {
    // git accepts `remote add -- -x`, so the name can reach argv as an option.
    const weird = path.join(dir, "weird.git");
    execSync(`git init -q -b main --bare ${JSON.stringify(weird)}`);
    execSync(`git remote add -- -x ${JSON.stringify(weird)}`, { cwd: root });
    commit("first");

    await push(root, "main", { mode: "publish", remote: "-x" });

    expect(git("log --format=%s -1", weird)).toContain("first");
    expect(git("rev-parse --abbrev-ref main@{u}").trim()).toBe("-x/main");
  });

  test("publishing can name a different branch on the remote", async () => {
    commit("first");

    await push(root, "main", { mode: "publish", remote: "origin", remoteBranch: "feature/thing" });

    expect(git("rev-parse --abbrev-ref main@{u}").trim()).toBe("origin/feature/thing");
    expect(git('branch --format="%(refname:short)"', remote).trim()).toBe("feature/thing");
  });

  test("publishByConfig names no destination — push.default resolves it", async () => {
    commit("first");
    git("config push.default current");

    await push(root, "main", { mode: "publishByConfig" });

    expect(git("rev-parse --abbrev-ref main@{u}").trim()).toBe("origin/main");
  });

  test("pushesToCurrentByDefault reads git's own effective config", async () => {
    expect(await pushesToCurrentByDefault(root)).toBe(false);
    git("config push.default simple");
    expect(await pushesToCurrentByDefault(root)).toBe(false);
    git("config push.default current");
    expect(await pushesToCurrentByDefault(root)).toBe(true);
  });

  test("a first publish cannot use --force-with-lease, but plain force lands", async () => {
    // The remote already has an unrelated main and we have never fetched it, so
    // there is no refs/remotes/origin/main for a lease to compare against.
    const other = path.join(dir, "other");
    execSync(`git clone -q ${JSON.stringify(remote)} ${JSON.stringify(other)}`);
    git("config user.email o@o", other);
    git("config user.name o", other);
    commit("theirs", other);
    git("push -q -u origin main", other);
    commit("ours");

    let rejection: unknown = null;
    try {
      await push(root, "main", { mode: "publish", remote: "origin" });
    } catch (error) {
      rejection = error;
    }
    expect(isPushRejection(rejection)).toBe(true);

    // Measured rather than asserted through our API, which makes the
    // combination unexpressible: no tracking ref means the lease cannot work.
    let leased = "";
    try {
      execSync(
        "git push --porcelain --force-with-lease --set-upstream -- origin refs/heads/main:main",
        {
          cwd: root,
          encoding: "utf8",
        },
      );
    } catch (error) {
      leased = String((error as { stdout?: string }).stdout ?? "");
    }
    expect(leased).toContain("stale info");

    await push(root, "main", { mode: "publish", remote: "origin", force: true });
    expect(git("log --format=%s -1", remote)).toContain("ours");
  });

  test("an upstream push targets the TRACKED branch, not the local name", async () => {
    // The shape publish-as creates. Under push.default=current a destination-less
    // push would quietly create a second remote branch called "main" and leave
    // the tracked one behind; under `simple` it refuses outright.
    commit("first");
    git("push -q --set-upstream origin refs/heads/main:feature/thing");
    git("config push.default current");
    commit("second");

    await push(root, "main", { mode: "upstream", remote: "origin", remoteBranch: "feature/thing" });

    expect(git("log --format=%s -1 feature/thing", remote)).toContain("second");
    expect(git('branch --format="%(refname:short)"', remote).trim()).toBe("feature/thing");
  });

  test("isForceableRejection separates what force fixes from what it cannot", async () => {
    commit("first");
    await push(root, "main", { mode: "publish", remote: "origin" });

    // A hook decline also prints a `!` line, but no force resolves it.
    const hook = path.join(remote, "hooks", "pre-receive");
    fs.writeFileSync(hook, "#!/bin/sh\nexit 1\n");
    fs.chmodSync(hook, 0o755);
    commit("second");
    let declined: unknown = null;
    try {
      await push(root, "main", { mode: "upstream", remote: "origin", remoteBranch: "main" });
    } catch (error) {
      declined = error;
    }
    expect(isPushRejection(declined)).toBe(true);
    expect(isForceableRejection(declined)).toBe(false);

    // A genuine non-fast-forward does qualify.
    fs.rmSync(hook);
    const other = path.join(dir, "other");
    execSync(`git clone -q ${JSON.stringify(remote)} ${JSON.stringify(other)}`);
    git("config user.email o@o", other);
    git("config user.name o", other);
    commit("theirs", other);
    git("push -q", other);
    let stale: unknown = null;
    try {
      await push(root, "main", { mode: "upstream", remote: "origin", remoteBranch: "main" });
    } catch (error) {
      stale = error;
    }
    expect(isForceableRejection(stale)).toBe(true);
  });

  test("a non-fast-forward rejection is detected from porcelain output, not prose", async () => {
    commit("first");
    await push(root, "main", { mode: "publish", remote: "origin" });

    // Diverge the remote via a second clone.
    const other = path.join(dir, "other");
    execSync(`git clone -q ${JSON.stringify(remote)} ${JSON.stringify(other)}`);
    git("config user.email o@o", other);
    git("config user.name o", other);
    commit("remote work", other);
    git("push -q", other);

    commit("local work");
    let rejection: unknown = null;
    try {
      await push(root, "main", { mode: "upstream", remote: "origin", remoteBranch: "main" });
    } catch (error) {
      rejection = error;
    }
    expect(rejection).not.toBeNull();
    expect(isPushRejection(rejection)).toBe(true);

    // force-with-lease resolves it (the confirm flow's action).
    git("fetch -q origin");
    await push(root, "main", {
      mode: "upstream",
      remote: "origin",
      remoteBranch: "main",
      forceWithLease: true,
    });
    expect(git("log --format=%s -1", remote)).toContain("local work");
  });
});

describe("upstream", () => {
  /** The upstream as git itself resolves it; throws when there is none. */
  const upstreamOf = (branch: string) => git(`rev-parse --abbrev-ref ${branch}@{u}`).trim();

  beforeEach(() => {
    commit("base");
    git("push -q -u origin main");
  });

  test("set points an untracked branch at a remote branch", async () => {
    git("branch feature");
    expect(() => upstreamOf("feature")).toThrow();

    await setUpstream(root, "feature", "origin/main");
    expect(upstreamOf("feature")).toBe("origin/main");
  });

  test("set re-points a branch that already tracks something", async () => {
    git("branch feature");
    git("push -q -u origin feature");
    expect(upstreamOf("feature")).toBe("origin/feature");

    await setUpstream(root, "feature", "origin/main");
    expect(upstreamOf("feature")).toBe("origin/main");
  });

  test("unset leaves the branch tracking nothing", async () => {
    expect(upstreamOf("main")).toBe("origin/main");

    await unsetUpstream(root, "main");
    expect(() => upstreamOf("main")).toThrow();
    expect(git('branch --format="%(refname:short)"')).toContain("main");
  });

  test("a branch cannot be set as its own upstream", async () => {
    // git accepts this: exit 0, a stderr warning, and the old upstream kept.
    // The UI refuses it up front; this pins the behavior that forced that.
    git("branch feature");
    await setUpstream(root, "feature", "origin/main");
    await setUpstream(root, "feature", "feature");
    expect(upstreamOf("feature")).toBe("origin/main");
  });

  test("setting a nonexistent upstream fails instead of writing a dangling one", async () => {
    git("branch feature");
    let rejection: unknown = null;
    try {
      await setUpstream(root, "feature", "origin/nope");
    } catch (error) {
      rejection = error;
    }
    expect(rejection).toBeInstanceOf(GitError);
    expect(() => upstreamOf("feature")).toThrow();
  });

  test("unset on a branch with no upstream is an error, not a silent no-op", async () => {
    git("branch feature");
    let rejection: unknown = null;
    try {
      await unsetUpstream(root, "feature");
    } catch (error) {
      rejection = error;
    }
    expect(rejection).toBeInstanceOf(GitError);
  });
});

describe("tags", () => {
  test("a message makes an annotated tag object; none makes a lightweight ref", async () => {
    commit("base");
    await createTag(root, "light", "HEAD");
    await createTag(root, "heavy", "HEAD", "release notes");

    // cat-file -t is the distinction itself: a lightweight tag's ref resolves
    // straight to the commit, an annotated one to a tag object.
    expect(git("cat-file -t light").trim()).toBe("commit");
    expect(git("cat-file -t heavy").trim()).toBe("tag");
  });

  test("a multi-line message round-trips through stdin", async () => {
    commit("base");
    await createTag(root, "heavy", "HEAD", "subject\n\nbody line one\nbody line two");

    // The helper interpolates into a shell, so the format's parens need quoting.
    const contents = git("tag -l --format='%(contents)' heavy");
    expect(contents).toContain("subject");
    expect(contents).toContain("body line two");
  });

  test("createTag targets the given ref, not HEAD", async () => {
    commit("first");
    const first = git("rev-parse HEAD").trim();
    commit("second");
    await createTag(root, "onfirst", first);

    expect(git("rev-parse onfirst^{commit}").trim()).toBe(first);
  });

  test("tag.gpgSign=true never reaches an editor (it used to hang the write chain)", async () => {
    commit("base");
    git("config tag.gpgSign true");

    // The old lightweight path (`git tag -- name ref`, no message): signing needs
    // a tag object, so git demanded a message and launched $EDITOR with stdin
    // closed — inside enqueue, wedging every later mutation.
    let failure: unknown = null;
    try {
      await createTag(root, "signed", "HEAD");
    } catch (error) {
      failure = error;
    }

    if (failure) {
      // No gpg on this machine: git must fail at SIGNING, never at the editor.
      expect(failure).toBeInstanceOf(GitError);
      const reason = (failure as GitError).message;
      expect(reason).toContain("gpg");
      expect(reason).not.toContain("editor");
    } else {
      // gpg present: a signed tag is necessarily an annotated tag object.
      expect(git("cat-file -t signed").trim()).toBe("tag");
    }
  });

  test("tag.gpgSign=false leaves the lightweight path lightweight", async () => {
    commit("base");
    git("config tag.gpgSign false");
    await createTag(root, "light", "HEAD");

    // The signing check must not accidentally annotate every tag.
    expect(git("cat-file -t light").trim()).toBe("commit");
  });

  test("a dash-leading name is rejected as a name, never parsed as a flag", async () => {
    commit("base");
    // Without `--`, this is `git tag -a <sha>`: git reads -a as "annotated",
    // takes the sha as the NAME, and opens an editor for the message — which
    // hangs us, since git's stdin is closed. It must fail as a bad name instead.
    const sha = git("rev-parse HEAD").trim();
    let failure: unknown = null;
    try {
      await createTag(root, "-a", sha);
    } catch (error) {
      failure = error;
    }
    expect(failure).not.toBeNull();
    expect(git("tag -l").trim()).toBe("");
  });

  test("deleteTag removes the ref", async () => {
    commit("base");
    await createTag(root, "doomed", "HEAD");
    await deleteTag(root, "doomed");

    expect(git("tag -l").trim()).toBe("");
  });

  test("pushTag publishes; re-pushing the SAME tag resolves rather than rejecting", async () => {
    commit("base");
    await createTag(root, "v1", "HEAD", "one");
    await pushTag(root, "origin", "v1");
    expect(git("tag -l", remote).trim()).toBe("v1");

    // Idempotent: an unchanged tag is "Everything up-to-date", not a rejection.
    // Only a MOVED tag rejects, which is why there is no force path in the UI.
    await pushTag(root, "origin", "v1");
  });

  test("pushing a tag the remote has pointing elsewhere is a porcelain rejection", async () => {
    commit("base");
    await createTag(root, "v1", "HEAD");
    await pushTag(root, "origin", "v1");

    commit("later");
    git("tag -f v1");
    let rejection: unknown = null;
    try {
      await pushTag(root, "origin", "v1");
    } catch (error) {
      rejection = error;
    }
    expect(rejection).not.toBeNull();
    expect(isPushRejection(rejection)).toBe(true);
  });

  test("checkoutTag detaches HEAD at the tag, preferring it over a same-named branch", async () => {
    commit("first");
    const first = git("rev-parse HEAD").trim();
    await createTag(root, "v1", "HEAD");
    commit("second");
    // A BRANCH also named v1: `git checkout v1` would pick this one.
    git(`branch v1 HEAD`);

    await checkoutTag(root, "v1");

    expect(git("rev-parse HEAD").trim()).toBe(first);
    expect(git("symbolic-ref -q HEAD || true").trim()).toBe("");
  });
});

describe("commitMessage error contract", () => {
  test("missing ref (unborn HEAD) is an empty prefill; real messages round-trip", async () => {
    // Fresh repo, no commits: exit 128 is the ONE swallowed case.
    expect(await commitMessage(root, "HEAD")).toBe("");
    commit("real subject");
    expect(await commitMessage(root, "HEAD")).toContain("real subject");
  });
});

describe("isBranchMerged (locale-independent unmerged detection)", () => {
  test("true for merged, false for unmerged branches", async () => {
    commit("base");
    git("branch merged-branch");
    git("checkout -qb unmerged-branch");
    commit("diverging work");
    git("checkout -q main");

    expect(await isBranchMerged(root, "merged-branch")).toBe(true);
    expect(await isBranchMerged(root, "unmerged-branch")).toBe(false);
  });

  test("an unborn HEAD degrades to 'unmerged' instead of throwing", async () => {
    commit("base");
    git("branch keep");
    git("checkout -q --orphan empty");
    expect(await isBranchMerged(root, "keep")).toBe(false);
  });
});

describe("paper-cut batch: ignore, previous branch, hookless commit", () => {
  test("gitignorePattern anchors and escapes (incl. ? and \\, beyond lazygit)", () => {
    expect(gitignorePattern("plain.txt")).toBe("/plain.txt");
    expect(gitignorePattern("!lead.txt")).toBe("/\\!lead.txt");
    expect(gitignorePattern("#lead.txt")).toBe("/\\#lead.txt");
    expect(gitignorePattern("mid!bang.txt")).toBe("/mid!bang.txt"); // ! only matters at start
    expect(gitignorePattern("a[1]*b.txt")).toBe("/a\\[1\\]\\*b.txt");
    expect(gitignorePattern("file?abc")).toBe("/file\\?abc");
    expect(gitignorePattern("a\\b")).toBe("/a\\\\b");
  });

  test("ignoring an untracked file appends to .gitignore; git then ignores it", async () => {
    commit("base");
    // No trailing newline: the append must not concatenate onto this line.
    fs.writeFileSync(path.join(root, ".gitignore"), "existing.txt");
    fs.writeFileSync(path.join(root, "junk.log"), "j\n");

    await addToIgnoreFile(root, "junk.log", { exclude: false, tracked: false });

    expect(fs.readFileSync(path.join(root, ".gitignore"), "utf8")).toBe(
      "existing.txt\n/junk.log\n",
    );
    expect(git("status --porcelain")).not.toContain("junk.log");
  });

  test("ignoring a TRACKED file drops it from the index but keeps it on disk", async () => {
    commit("base");
    await addToIgnoreFile(root, "f.txt", { exclude: false, tracked: true });

    // Gone from the index, present on disk, and ignored (status shows only
    // the .gitignore we just created — never f.txt as untracked).
    expect(git("ls-files f.txt").trim()).toBe("");
    expect(fs.existsSync(path.join(root, "f.txt"))).toBe(true);
    expect(git("check-ignore f.txt").trim()).toBe("f.txt");
  });

  test("ignoring a STAGED-BUT-UNCOMMITTED file unstages it and still ignores (index A)", async () => {
    // The case lazygit gets wrong (leaves it staged): reset drops the A entry,
    // so the rm finds nothing — which must read as success, not exit 128.
    commit("base");
    fs.writeFileSync(path.join(root, "new.txt"), "n\n");
    git("add new.txt");
    expect(git("status --porcelain").trim()).toBe("A  new.txt");

    await addToIgnoreFile(root, "new.txt", { exclude: false, tracked: true });

    expect(git("ls-files new.txt").trim()).toBe("");
    expect(git("check-ignore new.txt").trim()).toBe("new.txt");
    expect(fs.existsSync(path.join(root, "new.txt"))).toBe(true);
  });

  test("exclude writes to .git/info/exclude, creating info/ when missing", async () => {
    commit("base");
    fs.rmSync(path.join(root, ".git", "info"), { recursive: true, force: true });
    fs.writeFileSync(path.join(root, "private.txt"), "p\n");

    await addToIgnoreFile(root, "private.txt", { exclude: true, tracked: false });

    expect(fs.readFileSync(path.join(root, ".git", "info", "exclude"), "utf8")).toBe(
      "/private.txt\n",
    );
    expect(git("status --porcelain")).not.toContain("private.txt");
    expect(fs.existsSync(path.join(root, ".gitignore"))).toBe(false);
  });

  test("checkoutPreviousBranch returns to the branch checked out before", async () => {
    commit("base");
    git("checkout -qb feature");
    expect(await checkoutPreviousBranch(root)).toBe("main");
    expect(git("branch --show-current").trim()).toBe("main");
    // And back again: @{-1} now names feature.
    expect(await checkoutPreviousBranch(root)).toBe("feature");
  });

  test("skipHooks commits through a failing pre-commit hook; a plain commit cannot", async () => {
    commit("base");
    // Pin hooksPath: an ambient global core.hooksPath (pre-commit framework,
    // husky-global) would silently bypass the repo-local hook below.
    git("config core.hooksPath .git/hooks");
    const hookDir = path.join(root, ".git", "hooks");
    fs.mkdirSync(hookDir, { recursive: true });
    const hook = path.join(hookDir, "pre-commit");
    fs.writeFileSync(hook, "#!/bin/sh\nexit 1\n");
    fs.chmodSync(hook, 0o755);
    fs.appendFileSync(path.join(root, "f.txt"), "more\n");
    git("add -A");

    let blocked: unknown = null;
    try {
      await commitMutation(root, "blocked");
    } catch (error) {
      blocked = error;
    }
    expect(blocked).not.toBeNull();

    // The DELIBERATE lazygit divergence, pinned: a "WIP"-prefixed MESSAGE
    // alone never routes a plain commit around its hooks.
    let prefixBlocked: unknown = null;
    try {
      await commitMutation(root, "WIP: still runs hooks");
    } catch (error) {
      prefixBlocked = error;
    }
    expect(prefixBlocked).not.toBeNull();

    await commitMutation(root, "WIP", { skipHooks: true });
    expect(git("log --format=%s -1").trim()).toBe("WIP");
  });
});

describe("stash variants (the S menu)", () => {
  test("staged-only stashes the index and leaves the worktree edit", async () => {
    commit("base");
    fs.writeFileSync(path.join(root, "staged.txt"), "s\n");
    git("add staged.txt");
    fs.appendFileSync(path.join(root, "f.txt"), "worktree edit\n");

    await stashPushMode(root, "just staged", "staged");
    expect(git("stash list")).toContain("just staged");
    // The staged file left the index AND the worktree (it lives in the stash)…
    expect(git("status --porcelain")).not.toContain("staged.txt");
    // …while the unstaged edit stayed put.
    expect(fs.readFileSync(path.join(root, "f.txt"), "utf8")).toContain("worktree edit");
  });

  test("keep-index stashes everything but the index survives", async () => {
    commit("base");
    fs.writeFileSync(path.join(root, "staged.txt"), "s\n");
    git("add staged.txt");
    fs.appendFileSync(path.join(root, "f.txt"), "worktree edit\n");

    await stashPushMode(root, "", "keepIndex");
    expect(git("stash list").trim()).not.toBe("");
    // Staged entry survives in the index; the unstaged edit was stashed away.
    expect(git("diff --cached --name-only")).toContain("staged.txt");
    expect(fs.readFileSync(path.join(root, "f.txt"), "utf8")).not.toContain("worktree edit");
  });

  test("all (tracked only) leaves untracked files alone", async () => {
    commit("base");
    fs.appendFileSync(path.join(root, "f.txt"), "tracked edit\n");
    fs.writeFileSync(path.join(root, "loose.txt"), "untracked\n");

    await stashPushMode(root, "", "all");
    expect(fs.readFileSync(path.join(root, "f.txt"), "utf8")).not.toContain("tracked edit");
    expect(fs.existsSync(path.join(root, "loose.txt"))).toBe(true);
  });
});

describe("renameStash", () => {
  /** Three stashes, newest first: stash@{0} = three … stash@{2} = one. */
  function seedThree() {
    commit("base");
    for (const name of ["one", "two", "three"]) {
      fs.appendFileSync(path.join(root, "f.txt"), `${name}\n`);
      git(`stash push -qm "${name}"`);
    }
  }

  /** The entry the panel would hand the mutation — ref, summary AND hash. */
  const entryAt = (index: number) => ({
    ref: `stash@{${index}}`,
    summary: git(`log -g --format=%gs -1 stash@{${index}}`).trim(),
    hash: git(`rev-parse stash@{${index}}`).trim(),
  });

  test("renames in place of the old entry and keeps its content", async () => {
    seedThree();
    const before = git("rev-parse stash@{1}").trim();

    await renameStash(root, entryAt(1), "renamed two");

    const list = git("stash list");
    // The renamed entry moves to the TOP (store pushes onto the reflog) and
    // loses the "On <branch>:" prefix — both documented consequences.
    expect(list.split("\n")[0]).toContain("renamed two");
    expect(list).not.toContain("On main: two");
    expect(list.split("\n").filter(Boolean)).toHaveLength(3);
    // Same commit, so the stashed work itself is untouched.
    expect(git("rev-parse stash@{0}").trim()).toBe(before);
    expect(git("stash show -p stash@{0}")).toContain("+two");
  });

  test("the other stashes survive, in order", async () => {
    seedThree();
    await renameStash(root, entryAt(1), "renamed two");
    const refs = git("stash list --format=%gs").split("\n").filter(Boolean);
    expect(refs).toEqual(["renamed two", "On main: three", "On main: one"]);
  });

  test("renames stash@{0} — the cursor's default row — leaving it in place", async () => {
    seedThree();
    const before = git("rev-parse stash@{0}").trim();
    await renameStash(root, entryAt(0), "top entry");
    // The case store-then-drop could not do: `stash store` is a NO-OP when
    // refs/stash already points at that commit, so the drop has to come first.
    expect(git("stash list --format=%gs").split("\n").filter(Boolean)).toEqual([
      "top entry",
      "On main: two",
      "On main: one",
    ]);
    expect(git("rev-parse stash@{0}").trim()).toBe(before);
  });

  // The hole a summary check cannot close: `git stash` with no message writes
  // "WIP on <branch>: <sha> <subject>", identical for two stashes on one base.
  test("identifies the entry by hash, so duplicate summaries cannot misfire", async () => {
    commit("base");
    fs.appendFileSync(path.join(root, "f.txt"), "first\n");
    git("stash push -q");
    fs.appendFileSync(path.join(root, "f.txt"), "second\n");
    git("stash push -q");
    const summaries = git("stash list --format=%gs").split("\n").filter(Boolean);
    expect(summaries[0]).toBe(summaries[1]!); // the premise

    const older = entryAt(1);
    // An external stash shifts the older entry from 1 to 2; a summary-matching
    // check would compare stash@{1}'s IDENTICAL text and rename the wrong one.
    fs.appendFileSync(path.join(root, "f.txt"), "third\n");
    git("stash push -q");
    const failure = await renameStash(root, older, "renamed").catch((error: unknown) => error);
    expect(String(failure)).toMatch(/changed underneath/);
    expect(git("stash list")).not.toContain("renamed");
  });

  test("refuses a ref that is not a stash selector", async () => {
    seedThree();
    const failure = await renameStash(root, { ...entryAt(0), ref: "refs/stash" }, "nope").catch(
      (error: unknown) => error,
    );
    expect(String(failure)).toMatch(/unrecognized stash ref/);
    expect(git("stash list").split("\n").filter(Boolean)).toHaveLength(3);
  });

  test("refuses when the list moved underneath the selection", async () => {
    seedThree();
    const target = entryAt(1);
    // The panel showed "two" at stash@{1}; an external stash renumbered it.
    fs.appendFileSync(path.join(root, "f.txt"), "four\n");
    git('stash push -qm "four"');

    const failure = await renameStash(root, target, "renamed two").catch((error: unknown) => error);
    expect(String(failure)).toMatch(/changed underneath/);
    // Nothing was written: all four stashes intact, none renamed.
    expect(git("stash list").split("\n").filter(Boolean)).toHaveLength(4);
    expect(git("stash list")).not.toContain("renamed two");
  });

  test("refuses an empty message rather than storing git's default", async () => {
    seedThree();
    const failure = await renameStash(root, entryAt(0), "   ").catch((error: unknown) => error);
    expect(String(failure)).toMatch(/cannot be empty/);
    expect(git("stash list").split("\n").filter(Boolean)).toHaveLength(3);
  });
});

test("staged-only REFUSES a partially staged file (git would mint an orphan stash)", async () => {
  commit("base");
  fs.appendFileSync(path.join(root, "f.txt"), "staged half\n");
  git("add f.txt");
  fs.appendFileSync(path.join(root, "f.txt"), "unstaged half\n"); // MM

  let failure: unknown = null;
  try {
    await stashPushMode(root, "", "staged");
  } catch (error) {
    failure = error;
  }
  expect(String(failure)).toContain("partially staged");
  // The refusal ran BEFORE git: no orphan entry, index untouched.
  expect(git("stash list").trim()).toBe("");
  expect(git("diff --cached --name-only")).toContain("f.txt");
});

describe("skip during a paused operation", () => {
  test("canSkipOperation matches git's --skip surface (no merge, no bisect)", () => {
    expect(canSkipOperation("rebasing")).toBe(true);
    expect(canSkipOperation("cherry-picking")).toBe(true);
    expect(canSkipOperation("reverting")).toBe(true);
    expect(canSkipOperation("merging")).toBe(false);
    expect(canSkipOperation("bisecting")).toBe(false);
    expect(canSkipOperation("normal")).toBe(false);
  });

  test("skipOperation drops a conflicting cherry-pick and clears the marker", async () => {
    commit("base");
    git("checkout -q -b side");
    fs.writeFileSync(path.join(root, "f.txt"), "side\n");
    git("add -A");
    git('commit -qm "side edit"');
    git("checkout -q main");
    fs.writeFileSync(path.join(root, "f.txt"), "main\n");
    git("add -A");
    git('commit -qm "main edit"');

    expect(() => git("cherry-pick side")).toThrow();
    expect(fs.existsSync(path.join(root, ".git", "CHERRY_PICK_HEAD"))).toBe(true);

    await skipOperation(root, "cherry-picking");
    expect(fs.existsSync(path.join(root, ".git", "CHERRY_PICK_HEAD"))).toBe(false);
    expect(git("log --format=%s")).not.toContain("side edit");
    expect(fs.readFileSync(path.join(root, "f.txt"), "utf8")).toBe("main\n");
  });

  test("skipOperation is a no-op for activities without a skip step", async () => {
    commit("base");
    expect(await skipOperation(root, "merging")).toBe(null);
    expect(await skipOperation(root, "normal")).toBe(null);
  });
});

describe("pull modes", () => {
  /** Push main with upstream, then advance the remote from a second clone. */
  async function publishAndDiverge() {
    commit("first");
    await push(root, "main", { mode: "publish", remote: "origin" });
    const other = path.join(dir, "other");
    execSync(`git clone -q ${JSON.stringify(remote)} ${JSON.stringify(other)}`);
    git("config user.email o@o", other);
    git("config user.name o", other);
    commit("remote work", other);
    git("push -q", other);
  }

  /** A local commit on its OWN file, so merge/rebase pulls stay conflict-free. */
  function commitLocal() {
    fs.writeFileSync(path.join(root, "local.txt"), "local\n");
    git("add -A");
    git('commit -qm "local work"');
  }

  test("merge mode resolves divergence with a merge commit", async () => {
    await publishAndDiverge();
    commitLocal();
    // The hardest override claim: --no-rebase must beat pull.rebase=interactive
    // (and the GIT_SEQUENCE_EDITOR guard must keep the TUI un-hangable).
    git("config pull.rebase interactive");
    await pull(root, "merge");
    expect(git("log --merges --format=%s").trim()).not.toBe("");
    expect(git("log --format=%s")).toContain("remote work");
  });

  test("rebase mode replays local work — linear history", async () => {
    await publishAndDiverge();
    commitLocal();
    await pull(root, "rebase");
    expect(git("log --merges").trim()).toBe("");
    expect(git("log --format=%s -1")).toContain("local work");
    expect(git("log --format=%s")).toContain("remote work");
  });

  test("ff-only refuses divergence and leaves the repo untouched", async () => {
    await publishAndDiverge();
    commit("local work");
    let failure: unknown = null;
    try {
      await pull(root, "ff-only");
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(GitError);
    expect(git("log --format=%s -1")).toContain("local work");
    expect(fs.existsSync(path.join(root, ".git", "MERGE_HEAD"))).toBe(false);
  });

  test("ff-only fast-forwards a merely-behind branch", async () => {
    await publishAndDiverge(); // no local commit: behind, not diverged
    await pull(root, "ff-only");
    expect(git("log --format=%s -1")).toContain("remote work");
    expect(git("log --merges").trim()).toBe("");
  });

  test("auto adds no flag — git's own pull.rebase decides", async () => {
    await publishAndDiverge();
    commitLocal();
    git("config pull.rebase true");
    await pull(root);
    expect(git("log --merges").trim()).toBe("");
    expect(git("log --format=%s -1")).toContain("local work");
  });
});

describe("merge variants, revert -m, detached checkout", () => {
  /** side branch diverges from base; main advances so ff is impossible,
   *  but content stays conflict-free (different files). */
  function seedMergeable(conflictFree = true) {
    commit("base");
    git("checkout -q -b side");
    fs.writeFileSync(path.join(root, "side.txt"), "side\n");
    git("add -A");
    git('commit -qm "side work"');
    git("checkout -q main");
    if (conflictFree) {
      fs.writeFileSync(path.join(root, "main.txt"), "main\n");
      git("add -A");
      git('commit -qm "main work"');
    }
  }

  test("no-ff forces a merge commit even when fast-forward is possible", async () => {
    seedMergeable(false); // main did not advance: ff would be possible
    await mergeBranch(root, "side", "no-ff");
    expect(git("log --merges --format=%s").trim()).not.toBe("");
    expect(git("rev-list --count HEAD").trim()).toBe("3"); // base + side + merge
  });

  test("squash stages the branch's changes without committing", async () => {
    seedMergeable();
    await mergeBranch(root, "side", "squash");
    expect(git("log --merges").trim()).toBe(""); // no merge commit
    expect(git("log --format=%s -1")).toContain("main work"); // HEAD unmoved
    expect(git("diff --cached --name-only")).toContain("side.txt"); // staged
  });

  test("default merge fast-forwards when possible", async () => {
    seedMergeable(false);
    await mergeBranch(root, "side");
    expect(git("log --merges").trim()).toBe("");
    expect(git("log --format=%s -1")).toContain("side work");
  });

  test("revertCommit -m 1 unwinds a merge against its first parent", async () => {
    seedMergeable();
    await mergeBranch(root, "side", "no-ff");
    const mergeSha = git("rev-parse HEAD").trim();
    await revertCommit(root, mergeSha, true);
    expect(git("log --format=%s -1")).toContain("Revert");
    // side.txt was brought in by the merge; the revert removes it again.
    expect(fs.existsSync(path.join(root, "side.txt"))).toBe(false);
    expect(fs.existsSync(path.join(root, "main.txt"))).toBe(true); // mainline kept
  });

  test("checkoutCommitDetached detaches HEAD at the sha", async () => {
    commit("first");
    const first = git("rev-parse HEAD").trim();
    commit("second");
    await checkoutCommitDetached(root, first);
    expect(git("rev-parse HEAD").trim()).toBe(first);
    // Detached: HEAD is not a symbolic ref anymore.
    expect(() => git("symbolic-ref -q HEAD")).toThrow();
  });
});

describe("rebaseBranch (--rebase-merges, --onto exclusive range)", () => {
  const revParse = (rev: string) => git(`rev-parse ${rev}`).trim();

  test("a merge commit in the replayed range SURVIVES instead of being linearized", async () => {
    // base A; main advances with an EMPTY commit so its tree still equals A's
    // (the rebased tip's tree can then be compared exactly). feature carries a
    // real merge above A.
    commit("base");
    const a = revParse("HEAD");
    git('commit -q --allow-empty -m "main advance"');
    git(`checkout -qb feature ${a}`);
    fs.writeFileSync(path.join(root, "f.txt"), "f\n");
    git("add -A");
    git('commit -qm "F1"');
    git(`checkout -qb side ${a}`);
    fs.writeFileSync(path.join(root, "s.txt"), "s\n");
    git("add -A");
    git('commit -qm "S1"');
    git("checkout -q feature");
    git("merge --no-edit -q side");
    const treeBefore = revParse("HEAD^{tree}");

    await rebaseBranch(root, "main");

    // --rebase-merges re-creates the merge: a 2-parent commit is still present
    // (a rev-list --parents line with three tokens).
    const parentLines = git("rev-list --parents HEAD")
      .split("\n")
      .filter(Boolean)
      .map((line) => line.trim().split(" "));
    expect(parentLines.some((tokens) => tokens.length === 3)).toBe(true);
    // Content preserved: the empty main advance left the target tree equal to
    // A's, so replaying feature yields the identical tip tree.
    expect(revParse("HEAD^{tree}")).toBe(treeBefore);
    // The rebase actually moved feature onto main's advance (not a no-op).
    expect(git("merge-base --is-ancestor main HEAD && echo yes || echo no").trim()).toBe("yes");
  });

  test("fromBase replays EXACTLY fromBase..HEAD onto the target, exclusive of fromBase", async () => {
    commit("base");
    const a = revParse("HEAD");
    git(`checkout -qb target ${a}`);
    fs.writeFileSync(path.join(root, "t.txt"), "t\n");
    git("add -A");
    git('commit -qm "T1"');
    const t1 = revParse("HEAD");
    git(`checkout -qb feature ${a}`);
    fs.writeFileSync(path.join(root, "c1.txt"), "c1\n");
    git("add -A");
    git('commit -qm "C1"');
    const c1 = revParse("HEAD");
    fs.writeFileSync(path.join(root, "c2.txt"), "c2\n");
    git("add -A");
    git('commit -qm "C2"');
    fs.writeFileSync(path.join(root, "c3.txt"), "c3\n");
    git("add -A");
    git('commit -qm "C3"');

    await rebaseBranch(root, "target", c1);

    // C2, C3 moved; C1 is the boundary and is NOT replayed.
    expect(git("log --format=%s").split("\n").filter(Boolean)).toEqual(["C3", "C2", "T1", "base"]);
    // C1's content is gone (it was excluded), C2/C3/target content stayed.
    expect(fs.existsSync(path.join(root, "c1.txt"))).toBe(false);
    expect(fs.existsSync(path.join(root, "c2.txt"))).toBe(true);
    expect(fs.existsSync(path.join(root, "c3.txt"))).toBe(true);
    expect(fs.existsSync(path.join(root, "t.txt"))).toBe(true);
    // The first moved commit (C2', now HEAD~1) parents onto the target tip.
    expect(revParse("HEAD~2")).toBe(t1);
    // C1 is no longer reachable from the rebased branch.
    expect(git("rev-list HEAD").split("\n").filter(Boolean)).not.toContain(c1);
  });

  test("--onto preserves merge topology inside the moved range", async () => {
    commit("base");
    const a = revParse("HEAD");
    git(`checkout -qb target ${a}`);
    fs.writeFileSync(path.join(root, "t.txt"), "t\n");
    git("add -A");
    git('commit -qm "T1"');
    // feature: A → C1, then a merge (F2 + S1) above C1.
    git(`checkout -qb feature ${a}`);
    fs.writeFileSync(path.join(root, "c1.txt"), "c1\n");
    git("add -A");
    git('commit -qm "C1"');
    const c1 = revParse("HEAD");
    fs.writeFileSync(path.join(root, "f2.txt"), "f2\n");
    git("add -A");
    git('commit -qm "F2"');
    git(`checkout -qb side ${c1}`);
    fs.writeFileSync(path.join(root, "s1.txt"), "s1\n");
    git("add -A");
    git('commit -qm "S1"');
    git("checkout -q feature");
    git("merge --no-edit -q side");

    await rebaseBranch(root, "target", c1);

    // The merge survived the transplant (2-parent commit present)…
    const parentLines = git("rev-list --parents HEAD")
      .split("\n")
      .filter(Boolean)
      .map((line) => line.trim().split(" "));
    expect(parentLines.some((tokens) => tokens.length === 3)).toBe(true);
    // …C1 excluded, its content gone; the merged sides' content present on target.
    expect(fs.existsSync(path.join(root, "c1.txt"))).toBe(false);
    expect(fs.existsSync(path.join(root, "f2.txt"))).toBe(true);
    expect(fs.existsSync(path.join(root, "s1.txt"))).toBe(true);
    expect(fs.existsSync(path.join(root, "t.txt"))).toBe(true);
  });

  test("a conflicting --onto rebase pauses as 'rebasing'; abort restores the original tip", async () => {
    // f.txt drifts on every branch so replaying C2 onto target conflicts.
    fs.writeFileSync(path.join(root, "f.txt"), "0\n");
    git("add -A");
    git('commit -qm "base"');
    const a = revParse("HEAD");
    git(`checkout -qb target ${a}`);
    fs.writeFileSync(path.join(root, "f.txt"), "t1\n");
    git("add -A");
    git('commit -qm "T1"');
    git(`checkout -qb feature ${a}`);
    fs.writeFileSync(path.join(root, "f.txt"), "c1\n");
    git("add -A");
    git('commit -qm "C1"');
    const c1 = revParse("HEAD");
    fs.writeFileSync(path.join(root, "f.txt"), "c2\n");
    git("add -A");
    git('commit -qm "C2"');
    const originalTip = revParse("HEAD");

    let failure: unknown = null;
    try {
      await rebaseBranch(root, "target", c1);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(GitError);
    // Detected from the marker file, never stderr prose.
    expect(readRepoActivity(path.join(root, ".git"))).toBe("rebasing");

    await abortOperation(root, "rebasing");
    expect(readRepoActivity(path.join(root, ".git"))).toBe("normal");
    expect(revParse("HEAD")).toBe(originalTip);
    expect(git("symbolic-ref --short HEAD").trim()).toBe("feature");
  });
});

describe("setIdentity", () => {
  test("repo scope writes user.name and user.email to the LOCAL config", async () => {
    await setIdentity(root, "repo", { name: "Ada Lovelace", email: "ada@example.com" });
    expect(git("config --get user.name").trim()).toBe("Ada Lovelace");
    expect(git("config --get user.email").trim()).toBe("ada@example.com");
    // Local scope specifically — not written to any --global file.
    expect(git("config --local --get user.name").trim()).toBe("Ada Lovelace");
    expect(git("config --local --get user.email").trim()).toBe("ada@example.com");
  });

  test("partial change (email only) leaves the name key untouched", async () => {
    // beforeEach already set local user.name t / user.email t@t.
    git('config user.name "Original Name"');
    git("config user.email original@example.com");
    await setIdentity(root, "repo", { email: "new@example.com" });
    expect(git("config --get user.name").trim()).toBe("Original Name");
    expect(git("config --get user.email").trim()).toBe("new@example.com");
  });

  test("global scope writes to GIT_CONFIG_GLOBAL, never the real ~/.gitconfig", async () => {
    // Pin the global config to a throwaway file: runGit spreads process.env
    // (gitRunner.ts:114 — proven by the file-contents assertion below), so this
    // makes it IMPOSSIBLE to touch the developer's real ~/.gitconfig. Restored
    // in the finally no matter what.
    const globalFile = path.join(dir, "fake-gitconfig");
    const saved = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = globalFile;
    // Bun's node execSync snapshots the env and ignores later process.env
    // mutations, so the readback helper must pass the pin EXPLICITLY (the app's
    // Bun.spawn spreads it live — that is the path under test).
    const globalGit = (args: string) =>
      execSync(`git ${args}`, {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, GIT_CONFIG_GLOBAL: globalFile },
      });
    try {
      await setIdentity(root, "global", { name: "Global User", email: "global@example.com" });
      // The values land in the pinned file...
      const contents = fs.readFileSync(globalFile, "utf8");
      expect(contents).toContain("Global User");
      expect(contents).toContain("global@example.com");
      // ...and read back as --global.
      expect(globalGit("config --global --get user.name").trim()).toBe("Global User");
      expect(globalGit("config --global --get user.email").trim()).toBe("global@example.com");
      // The repo's LOCAL identity is untouched (still the beforeEach values).
      expect(git("config --local --get user.name").trim()).toBe("t");
    } finally {
      if (saved === undefined) {
        delete process.env.GIT_CONFIG_GLOBAL;
      } else {
        process.env.GIT_CONFIG_GLOBAL = saved;
      }
    }
  });
});

describe("discard / clean whole-tree mutations", () => {
  /** A rich working tree: committed file, an ignored file+dir, an untracked
   *  file+dir, and a nested git repo (which `clean` skips without -ff). */
  function seedRichTree() {
    commit("base");
    fs.writeFileSync(path.join(root, ".gitignore"), "*.log\nbuild/\n");
    git("add .gitignore");
    git('commit -qm "ignore rules"');
    // untracked
    fs.writeFileSync(path.join(root, "untracked.txt"), "u\n");
    fs.mkdirSync(path.join(root, "udir"));
    fs.writeFileSync(path.join(root, "udir", "a.txt"), "a\n");
    // ignored file + dir
    fs.writeFileSync(path.join(root, "app.log"), "log\n");
    fs.mkdirSync(path.join(root, "build"));
    fs.writeFileSync(path.join(root, "build", "out.txt"), "o\n");
    // nested git repo
    const nested = path.join(root, "nested");
    fs.mkdirSync(nested);
    execSync("git init -q -b main", { cwd: nested });
    fs.writeFileSync(path.join(nested, "n.txt"), "n\n");
    execSync("git -c user.email=t@t -c user.name=t add n.txt", { cwd: nested });
    execSync("git -c user.email=t@t -c user.name=t commit -qm nn", { cwd: nested });
  }

  test("discardAllChanges resets tracked changes, deletes untracked, keeps ignored", async () => {
    // No nested repo here: this asserts a fully-clean tree, and a nested repo
    // legitimately survives a nuke (clean skips it) as an untracked entry.
    commit("base");
    fs.writeFileSync(path.join(root, ".gitignore"), "*.log\n");
    git("add .gitignore");
    git('commit -qm "ignore rules"');
    // f.txt: a staged change AND a further unstaged change.
    fs.writeFileSync(path.join(root, "f.txt"), "base\nstaged edit\n");
    git("add f.txt");
    fs.appendFileSync(path.join(root, "f.txt"), "unstaged edit\n");
    // an untracked file + dir, and an ignored file
    fs.writeFileSync(path.join(root, "untracked.txt"), "u\n");
    fs.mkdirSync(path.join(root, "udir"));
    fs.writeFileSync(path.join(root, "udir", "a.txt"), "a\n");
    fs.writeFileSync(path.join(root, "app.log"), "log\n");

    await discardAllChanges(root);

    // Nothing dirty (ignored files are not reported by porcelain anyway).
    expect(git("status --porcelain").trim()).toBe("");
    // Tracked file reverted to the committed content.
    expect(fs.readFileSync(path.join(root, "f.txt"), "utf8")).toBe("base\n");
    // Untracked file + dir gone.
    expect(fs.existsSync(path.join(root, "untracked.txt"))).toBe(false);
    expect(fs.existsSync(path.join(root, "udir"))).toBe(false);
    // Ignored file survives (that is -fd, not -fdx).
    expect(fs.existsSync(path.join(root, "app.log"))).toBe(true);
  });

  test("discardAllChanges wipes an unborn-HEAD repo's staged + untracked files", async () => {
    // No commit at all: reset has no HEAD to land on (the fallback path).
    fs.writeFileSync(path.join(root, "staged.txt"), "s\n");
    git("add staged.txt");
    fs.writeFileSync(path.join(root, "loose.txt"), "l\n");

    await discardAllChanges(root);

    expect(git("status --porcelain").trim()).toBe("");
    expect(fs.existsSync(path.join(root, "staged.txt"))).toBe(false);
    expect(fs.existsSync(path.join(root, "loose.txt"))).toBe(false);
  });

  test("discardAllChanges wipes an untracked-only unborn repo (empty index)", async () => {
    // Nothing staged: `rm -r --cached -- .` matches no index entry and exits
    // 128 — the fallback's load-bearing tolerance. Narrowing it to [0] makes
    // this nuke fail outright.
    fs.writeFileSync(path.join(root, "loose.txt"), "l\n");

    await discardAllChanges(root);

    expect(git("status --porcelain").trim()).toBe("");
    expect(fs.existsSync(path.join(root, "loose.txt"))).toBe(false);
  });

  test("discardAllChanges rethrows a non-unborn reset failure — the tree is NOT wiped", async () => {
    // A committed repo with tracked + untracked work. A held index.lock makes
    // reset --hard fail for a reason that is NOT an unborn HEAD; the fallback
    // (index wipe + clean -fd) must NOT run, or the whole tree is destroyed.
    commit("base"); // f.txt = "base\n" committed
    fs.writeFileSync(path.join(root, "f.txt"), "base\ndirty\n");
    fs.writeFileSync(path.join(root, "untracked.txt"), "u\n");
    const lock = path.join(root, ".git", "index.lock");
    fs.writeFileSync(lock, "");

    let failure: unknown;
    try {
      await discardAllChanges(root);
    } catch (error) {
      failure = error;
    } finally {
      fs.rmSync(lock, { force: true });
    }

    // The reset error surfaced instead of being swallowed into a wipe.
    expect(failure).toBeInstanceOf(GitError);
    // HEAD resolves, so the guard rethrew: tracked + untracked files survive.
    expect(fs.existsSync(path.join(root, "f.txt"))).toBe(true);
    expect(fs.readFileSync(path.join(root, "f.txt"), "utf8")).toBe("base\ndirty\n");
    expect(fs.existsSync(path.join(root, "untracked.txt"))).toBe(true);
  });

  test("unstageAll rethrows a non-unborn reset failure — the index is NOT emptied", async () => {
    // Same hazard as discardAllChanges above, one function over: the unborn-HEAD
    // fallback is `git rm -r --cached -- .`, which stages a DELETION of every
    // tracked file. A held index.lock stands in for any reason `reset` can fail
    // in a repo that does have commits (a killed write is another).
    commit("base");
    fs.writeFileSync(path.join(root, "f.txt"), "base\nstaged\n");
    git("add f.txt");
    const lock = path.join(root, ".git", "index.lock");
    fs.writeFileSync(lock, "");

    let failure: unknown;
    try {
      await unstageAll(root);
    } catch (error) {
      failure = error;
    } finally {
      fs.rmSync(lock, { force: true });
    }

    expect(failure).toBeInstanceOf(GitError);
    // Still STAGED, not staged-as-deleted: the wipe never ran.
    expect(git("status --porcelain").trim()).toBe("M  f.txt");
    expect(git("ls-files").trim()).toBe("f.txt");
  });

  test("unstageFile rethrows a non-unborn restore failure — the path stays indexed", async () => {
    commit("base");
    fs.writeFileSync(path.join(root, "f.txt"), "base\nstaged\n");
    git("add f.txt");
    const lock = path.join(root, ".git", "index.lock");
    fs.writeFileSync(lock, "");

    let failure: unknown;
    try {
      await unstageFile(root, { path: "f.txt" } as StatusEntry);
    } catch (error) {
      failure = error;
    } finally {
      fs.rmSync(lock, { force: true });
    }

    expect(failure).toBeInstanceOf(GitError);
    expect(git("status --porcelain").trim()).toBe("M  f.txt");
    expect(git("ls-files").trim()).toBe("f.txt");
  });

  test("unstaging in an unborn repo still falls back to dropping the index entry", async () => {
    // The fallback the guard must keep: no commit at all, so `restore --staged`
    // and `reset` have no HEAD to work from.
    fs.writeFileSync(path.join(root, "a.txt"), "a\n");
    fs.writeFileSync(path.join(root, "b.txt"), "b\n");
    git("add -A");

    await unstageFile(root, { path: "a.txt" } as StatusEntry);
    expect(git("status --porcelain")).toContain("?? a.txt");

    await unstageAll(root);
    expect(git("ls-files").trim()).toBe("");
  });

  test("discardUnstagedChanges keeps the staged blob and untracked files", async () => {
    commit("base"); // f.txt = "base\n"
    fs.writeFileSync(path.join(root, "f.txt"), "base\nstaged\n");
    git("add f.txt");
    fs.appendFileSync(path.join(root, "f.txt"), "unstaged\n");
    fs.writeFileSync(path.join(root, "untracked.txt"), "u\n");

    await discardUnstagedChanges(root);

    // The staged blob is intact — assert via git's index, not the fs alone.
    expect(git("show :f.txt")).toBe("base\nstaged\n");
    // Worktree matches the staged content (the unstaged tail is gone).
    expect(fs.readFileSync(path.join(root, "f.txt"), "utf8")).toBe("base\nstaged\n");
    // Untracked file is untouched — deleting it is a different option.
    expect(fs.existsSync(path.join(root, "untracked.txt"))).toBe(true);
  });

  test("cleanUntracked -fd removes untracked files and dirs but keeps ignored + nested", async () => {
    seedRichTree();
    await cleanUntracked(root, { ignored: false });
    expect(fs.existsSync(path.join(root, "untracked.txt"))).toBe(false);
    expect(fs.existsSync(path.join(root, "udir"))).toBe(false);
    expect(fs.existsSync(path.join(root, "app.log"))).toBe(true);
    expect(fs.existsSync(path.join(root, "build"))).toBe(true);
    expect(fs.existsSync(path.join(root, "nested"))).toBe(true);
  });

  test("cleanUntracked ignored:true removes untracked AND ignored (still skips nested)", async () => {
    seedRichTree();
    await cleanUntracked(root, { ignored: true });
    expect(fs.existsSync(path.join(root, "untracked.txt"))).toBe(false);
    expect(fs.existsSync(path.join(root, "udir"))).toBe(false);
    expect(fs.existsSync(path.join(root, "app.log"))).toBe(false);
    expect(fs.existsSync(path.join(root, "build"))).toBe(false);
    // Nested repo STILL survives — -fdx is not -ff.
    expect(fs.existsSync(path.join(root, "nested", "n.txt"))).toBe(true);
  });

  test("previewClean(-fd) predicts exactly what clean deletes (nested repo excluded)", async () => {
    seedRichTree();
    const preview = await previewClean(root, { ignored: false });
    // No overpromise: the nested repo is NOT listed (clean would skip it).
    expect(preview).not.toContain("nested/");
    expect(new Set(preview)).toEqual(new Set(["udir/", "untracked.txt"]));

    // Prove the prediction against reality: after a real clean, every previewed
    // path is gone and nothing previewed survives.
    await cleanUntracked(root, { ignored: false });
    for (const rel of preview) {
      expect(fs.existsSync(path.join(root, rel))).toBe(false);
    }
    // Paths the preview did NOT list are still present.
    expect(fs.existsSync(path.join(root, "app.log"))).toBe(true);
    expect(fs.existsSync(path.join(root, "nested", "n.txt"))).toBe(true);
  });

  test("previewClean(-fdx) predicts exactly what clean -fdx deletes (nested excluded)", async () => {
    seedRichTree();
    const preview = await previewClean(root, { ignored: true });
    expect(preview).not.toContain("nested/");
    expect(new Set(preview)).toEqual(new Set(["app.log", "build/", "udir/", "untracked.txt"]));

    await cleanUntracked(root, { ignored: true });
    for (const rel of preview) {
      expect(fs.existsSync(path.join(root, rel))).toBe(false);
    }
    expect(fs.existsSync(path.join(root, "nested", "n.txt"))).toBe(true);
  });
});

/**
 * Discarding one file, per state. `restore`/`checkout -- <path>` takes the
 * INDEX as its source, so every fully-staged shape used to exit 0 having done
 * nothing while the UI reported success — there was no coverage here at all.
 */
describe("discardFile", () => {
  const entryFor = async (target: string) => {
    const status = await loadStatus(root);
    const found = status.entries.find((entry) => entry.path === target);
    if (!found) {
      throw new Error(`no status entry for ${target}: ${JSON.stringify(status.entries)}`);
    }
    return found;
  };
  const clean = () => git("status --porcelain=v1").trim();

  beforeEach(() => {
    fs.writeFileSync(path.join(root, "mod.txt"), "one\ntwo\n");
    fs.writeFileSync(path.join(root, "del.txt"), "x\n");
    fs.writeFileSync(path.join(root, "ren.txt"), "r\n");
    git("add -A");
    git('commit -qm "base"');
  });

  test("a fully STAGED edit is discarded, not silently kept", async () => {
    fs.writeFileSync(path.join(root, "mod.txt"), "one\nCHANGED\n");
    git("add mod.txt");

    await discardFile(root, await entryFor("mod.txt"));

    expect(clean()).toBe("");
    expect(fs.readFileSync(path.join(root, "mod.txt"), "utf8")).toBe("one\ntwo\n");
  });

  test("a file staged AND edited again loses both halves", async () => {
    fs.writeFileSync(path.join(root, "mod.txt"), "one\nA\n");
    git("add mod.txt");
    fs.writeFileSync(path.join(root, "mod.txt"), "one\nA\nB\n");

    await discardFile(root, await entryFor("mod.txt"));

    expect(clean()).toBe("");
    expect(fs.readFileSync(path.join(root, "mod.txt"), "utf8")).toBe("one\ntwo\n");
  });

  test("a file staged as NEW is deleted — there is no HEAD version to restore", async () => {
    fs.writeFileSync(path.join(root, "new.txt"), "n\n");
    git("add new.txt");

    await discardFile(root, await entryFor("new.txt"));

    expect(clean()).toBe("");
    expect(fs.existsSync(path.join(root, "new.txt"))).toBe(false);
  });

  test("a staged DELETE brings the file back", async () => {
    git("rm -q del.txt");

    await discardFile(root, await entryFor("del.txt"));

    expect(clean()).toBe("");
    expect(fs.readFileSync(path.join(root, "del.txt"), "utf8")).toBe("x\n");
  });

  // loadStatus passes --no-renames, so a rename is never one entry: it arrives
  // as an independent staged delete plus a staged add, and discarding each
  // reverts the whole move. This pins that, so the missing rename branch stays
  // a measured consequence rather than an oversight.
  test("a rename arrives as a D/A pair, and discarding both undoes the move", async () => {
    git("mv ren.txt ren2.txt");
    const entries = (await loadStatus(root)).entries.map((entry) => `${entry.index} ${entry.path}`);
    expect(entries).toContain("D ren.txt");
    expect(entries).toContain("A ren2.txt");

    await discardFile(root, await entryFor("ren2.txt"));
    await discardFile(root, await entryFor("ren.txt"));

    expect(clean()).toBe("");
    expect(fs.readFileSync(path.join(root, "ren.txt"), "utf8")).toBe("r\n");
    expect(fs.existsSync(path.join(root, "ren2.txt"))).toBe(false);
  });

  test("an untracked file is deleted, and an unstaged edit still reverts", async () => {
    fs.writeFileSync(path.join(root, "untracked.txt"), "u\n");
    fs.writeFileSync(path.join(root, "mod.txt"), "one\nEDITED\n");

    await discardFile(root, await entryFor("untracked.txt"));
    await discardFile(root, await entryFor("mod.txt"));

    expect(clean()).toBe("");
    expect(fs.existsSync(path.join(root, "untracked.txt"))).toBe(false);
  });

  test("discardUnstagedFile leaves the staged half alone", async () => {
    fs.writeFileSync(path.join(root, "mod.txt"), "one\nA\n");
    git("add mod.txt");
    fs.writeFileSync(path.join(root, "mod.txt"), "one\nA\nB\n");

    await discardUnstagedFile(root, await entryFor("mod.txt"));

    expect(clean()).toBe("M  mod.txt");
    expect(fs.readFileSync(path.join(root, "mod.txt"), "utf8")).toBe("one\nA\n");
  });
});

/**
 * The conflict shapes, from two real merges. Every branch below was previously
 * unguarded: neutering the AA, DU, DD/AU and unmerged-reset arms together left
 * the whole suite green.
 */
describe("discardFile on a conflicted file", () => {
  const entryFor = async (target: string) => {
    const found = (await loadStatus(root)).entries.find((entry) => entry.path === target);
    if (!found) {
      throw new Error(`no status entry for ${target}`);
    }
    return found;
  };
  const shapes = async () =>
    (await loadStatus(root)).entries.map(
      (entry) => `${entry.index}${entry.worktree} ${entry.path}`,
    );

  test("AA / UU / DU each resolve, and the resolution is git's own", async () => {
    fs.writeFileSync(path.join(root, "both.txt"), "base\n");
    fs.writeFileSync(path.join(root, "delme.txt"), "base\n");
    git("add -A");
    git('commit -qm "base"');
    git("checkout -qb side");
    fs.writeFileSync(path.join(root, "both.txt"), "theirs\n");
    fs.writeFileSync(path.join(root, "delme.txt"), "theirs\n");
    fs.writeFileSync(path.join(root, "add.txt"), "theirs-only\n");
    git("add -A");
    git('commit -qm "theirs"');
    git("checkout -q main");
    fs.writeFileSync(path.join(root, "both.txt"), "ours\n");
    git("rm -q delme.txt");
    fs.writeFileSync(path.join(root, "add.txt"), "ours-only\n");
    git("add -A");
    git('commit -qm "ours"');
    try {
      git("merge side");
    } catch {
      // Expected: the merge conflicts.
    }
    expect(await shapes()).toEqual(
      expect.arrayContaining(["AA add.txt", "UU both.txt", "DU delme.txt"]),
    );

    // Added by both: ours is kept and re-staged, which is what leaves it resolved.
    await discardFile(root, await entryFor("add.txt"));
    expect(fs.readFileSync(path.join(root, "add.txt"), "utf8")).toBe("ours-only\n");
    // Deleted by us, modified by them: the delete IS the resolution.
    await discardFile(root, await entryFor("delme.txt"));
    expect(fs.existsSync(path.join(root, "delme.txt"))).toBe(false);
    // Plain content conflict: back to the pre-merge side.
    await discardFile(root, await entryFor("both.txt"));
    expect(fs.readFileSync(path.join(root, "both.txt"), "utf8")).toBe("ours\n");

    expect(git("diff --name-only --diff-filter=U").trim()).toBe("");
  });

  test("UA — added by THEM — is removed, not left half-registered", async () => {
    fs.writeFileSync(path.join(root, "ren.txt"), "r\n");
    git("add -A");
    git('commit -qm "base"');
    git("checkout -qb side");
    git("mv ren.txt theirs.txt");
    git('commit -qm "theirs"');
    git("checkout -q main");
    git("mv ren.txt ours.txt");
    git('commit -qm "ours"');
    try {
      git("merge side");
    } catch {
      // Expected.
    }
    expect(await shapes()).toEqual(
      expect.arrayContaining(["AU ours.txt", "DD ren.txt", "UA theirs.txt"]),
    );

    // The index letter is U here, so keying "added" off it alone let this fall
    // through to a checkout of a path the reset had just de-registered.
    await discardFile(root, await entryFor("theirs.txt"));
    expect(fs.existsSync(path.join(root, "theirs.txt"))).toBe(false);
    // AU and DD need nothing beyond the reset.
    await discardFile(root, await entryFor("ours.txt"));
    await discardFile(root, await entryFor("ren.txt"));
    expect(fs.readFileSync(path.join(root, "ours.txt"), "utf8")).toBe("r\n");

    expect(git("diff --name-only --diff-filter=U").trim()).toBe("");
  });
});
