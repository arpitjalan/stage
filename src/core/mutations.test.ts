import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import { GitError } from "./gitRunner";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  checkoutTag,
  commitMessage,
  createTag,
  deleteTag,
  isBranchMerged,
  isPushRejection,
  push,
  pushTag,
} from "./mutations";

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
    await push(root, "main", { hasUpstream: false });
    expect(git("log --format=%s -1", remote)).toContain("first");
  });

  test("a non-fast-forward rejection is detected from porcelain output, not prose", async () => {
    commit("first");
    await push(root, "main", { hasUpstream: false });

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
      await push(root, "main", { hasUpstream: true });
    } catch (error) {
      rejection = error;
    }
    expect(rejection).not.toBeNull();
    expect(isPushRejection(rejection)).toBe(true);

    // force-with-lease resolves it (the confirm flow's action).
    git("fetch -q origin");
    await push(root, "main", { hasUpstream: true, forceWithLease: true });
    expect(git("log --format=%s -1", remote)).toContain("local work");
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
    await pushTag(root, "v1");
    expect(git("tag -l", remote).trim()).toBe("v1");

    // Idempotent: an unchanged tag is "Everything up-to-date", not a rejection.
    // Only a MOVED tag rejects, which is why there is no force path in the UI.
    await pushTag(root, "v1");
  });

  test("pushing a tag the remote has pointing elsewhere is a porcelain rejection", async () => {
    commit("base");
    await createTag(root, "v1", "HEAD");
    await pushTag(root, "v1");

    commit("later");
    git("tag -f v1");
    let rejection: unknown = null;
    try {
      await pushTag(root, "v1");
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
