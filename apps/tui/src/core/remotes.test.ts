import { afterEach, beforeEach, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  addRemote,
  checkoutRemoteDetached,
  checkoutTrackingBranch,
  deleteRemoteBranch,
  deleteRemoteTag,
  fastForwardBranch,
  fetchBackground,
  fetchRemote,
  pushTag,
  removeRemote,
  renameRemote,
  setRemoteUrl,
} from "./mutations";
import { GitError } from "./gitRunner";
import { loadRemotes } from "./remotes";

let root: string;
let dirs: string[] = [];
const git = (args: string, cwd = root) =>
  execSync(`git ${args}`, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

function commit(subject: string, cwd = root) {
  fs.appendFileSync(path.join(cwd, "f.txt"), `${subject}\n`);
  git("add -A", cwd);
  git(`commit -qm "${subject}"`, cwd);
  return git("rev-parse HEAD", cwd).trim();
}

/** A bare repo next to `root`, usable as a file:// remote. */
function bareRemote(name: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `stage-remote-${name}-`));
  dirs.push(dir);
  git(`init -q -b main --bare ${JSON.stringify(dir)}`, os.tmpdir());
  return dir;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "stage-remotes-test-"));
  dirs = [root];
  git("init -q -b main");
  git("config user.email t@t");
  git("config user.name t");
  git("config commit.gpgsign false");
});

afterEach(() => {
  for (const dir of dirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("no remotes loads as an empty list, not an error", async () => {
  expect(await loadRemotes(root)).toEqual([]);
});

test("remotes load with URLs, push URLs, and origin sorted first", async () => {
  git("remote add zeta https://example.com/zeta.git");
  git("remote add origin https://example.com/origin.git");
  git("remote add alpha https://example.com/alpha.git");
  git("remote set-url --add alpha https://example.com/alpha2.git");
  git("config remote.alpha.pushurl https://push.example.com/alpha.git");

  const remotes = await loadRemotes(root);
  expect(remotes.map((remote) => remote.name)).toEqual(["origin", "alpha", "zeta"]);
  const alpha = remotes[1]!;
  expect(alpha.urls).toEqual(["https://example.com/alpha.git", "https://example.com/alpha2.git"]);
  expect(alpha.pushUrls).toEqual(["https://push.example.com/alpha.git"]);
});

test("tracking branches attach to their remote, newest first, HEAD symref dropped", async () => {
  const remote = bareRemote("a");
  commit("one");
  git(`remote add origin ${JSON.stringify(remote)}`);
  git("push -q origin main");
  git("push -q origin main:feature/nested");
  // The default-branch symref every clone carries — a branch list must not show it.
  git("remote set-head origin main");
  git("fetch -q origin");

  const remotes = await loadRemotes(root);
  expect(remotes).toHaveLength(1);
  const names = remotes[0]!.branches.map((branch) => branch.name);
  expect(names).toContain("main");
  expect(names).toContain("feature/nested"); // slashes survive the ref split
  expect(names).not.toContain("HEAD");
  for (const branch of remotes[0]!.branches) {
    expect(branch.remote).toBe("origin");
    expect(branch.date).not.toBe("");
  }
});

test("a dotted remote name loads (lazygit's [^.]+ regex would drop it)", async () => {
  git("remote add my.remote https://example.com/dotted.git");
  git("config remote.my.remote.pushurl https://push.example.com/dotted.git");

  const remotes = await loadRemotes(root);
  expect(remotes.map((r) => r.name)).toEqual(["my.remote"]);
  expect(remotes[0]!.urls).toEqual(["https://example.com/dotted.git"]);
  expect(remotes[0]!.pushUrls).toEqual(["https://push.example.com/dotted.git"]);
});

test("a dash-named remote created by another tool stays manageable (-- hardening)", async () => {
  const remote = bareRemote("dash");
  commit("one");
  // Our own addRemote refuses this shape; git itself does not — simulate the
  // external tool.
  git(`remote add -- -x ${JSON.stringify(remote)}`);
  git("push -q -- -x main:doomed");

  await fetchRemote(root, "-x");
  expect((await loadRemotes(root))[0]!.branches.map((b) => b.name)).toEqual(["doomed"]);
  await deleteRemoteBranch(root, "-x", "doomed");
  expect(git("branch", remote).trim()).toBe("");
  await setRemoteUrl(root, "-x", "https://example.com/x.git");
  await renameRemote(root, "-x", "sane");
  await removeRemote(root, "sane");
  expect(await loadRemotes(root)).toEqual([]);
});

test("branches attach by LONGEST remote-name match, not first slash", async () => {
  const remote = bareRemote("slash");
  commit("one");
  // git accepts a remote literally named "a/b"; its refs live under
  // refs/remotes/a/b/… and a naive first-slash split would invent a remote "a".
  git(`remote add -- a/b ${JSON.stringify(remote)}`);
  // Newer git REFUSES `remote add a` beside a/b ("superset of existing
  // remote") — the CI runner does, git 2.50 doesn't. The nested shape still
  // reaches the loader from configs written by older gits or other tools, so
  // construct it the way they would: straight into config.
  git(`config remote.a.url ${JSON.stringify(remote)}`);
  git('config remote.a.fetch "+refs/heads/*:refs/remotes/a/*"');
  git("push -q a/b main");
  git("fetch -q a/b");

  const remotes = await loadRemotes(root);
  const slashed = remotes.find((r) => r.name === "a/b");
  const plain = remotes.find((r) => r.name === "a");
  expect(slashed?.branches.map((b) => b.name)).toEqual(["main"]);
  expect(plain?.branches).toEqual([]);
});

test("addRemote + fetchRemote make the remote's branches appear", async () => {
  const remote = bareRemote("b");
  const seed = fs.mkdtempSync(path.join(os.tmpdir(), "stage-remotes-seed-"));
  dirs.push(seed);
  git(`clone -q ${JSON.stringify(remote)} ${JSON.stringify(seed)}`, os.tmpdir());
  git("config user.email t@t", seed);
  git("config user.name t", seed);
  git("checkout -qb main", seed);
  commit("seeded", seed);
  git("push -q origin main", seed);

  await addRemote(root, "upstream", remote);
  await fetchRemote(root, "upstream");
  const remotes = await loadRemotes(root);
  expect(remotes.map((r) => r.name)).toEqual(["upstream"]);
  expect(remotes[0]!.branches.map((b) => b.name)).toEqual(["main"]);
});

test("addRemote refuses a leading-dash name instead of wedging later argv", async () => {
  let refused: unknown = null;
  try {
    await addRemote(root, "-x", "https://example.com/x.git");
  } catch (error) {
    refused = error;
  }
  expect(String(refused)).toContain("invalid remote name");
  expect(await loadRemotes(root)).toEqual([]);
});

test("rename, set-url, and remove round-trip through config", async () => {
  git("remote add origin https://example.com/a.git");
  await renameRemote(root, "origin", "old");
  await setRemoteUrl(root, "old", "https://example.com/b.git");

  let remotes = await loadRemotes(root);
  expect(remotes.map((r) => r.name)).toEqual(["old"]);
  expect(remotes[0]!.urls).toEqual(["https://example.com/b.git"]);

  await removeRemote(root, "old");
  remotes = await loadRemotes(root);
  expect(remotes).toEqual([]);
});

test("checkoutTrackingBranch creates a local branch with the upstream SET", async () => {
  const remote = bareRemote("c");
  commit("one");
  git(`remote add origin ${JSON.stringify(remote)}`);
  git("push -q origin main:incoming");
  git("fetch -q origin");
  // The explicitness test: with autoSetupMerge off, a bare `checkout -b` off
  // the remote ref would produce a branch with NO upstream.
  git("config branch.autoSetupMerge false");

  await checkoutTrackingBranch(root, "incoming", "origin", "incoming");
  expect(git("branch --show-current").trim()).toBe("incoming");
  expect(git("rev-parse --abbrev-ref incoming@{upstream}").trim()).toBe("origin/incoming");
});

test("checkoutRemoteDetached prefers the remote ref over a same-named local branch", async () => {
  const remote = bareRemote("d");
  const first = commit("first");
  git(`remote add origin ${JSON.stringify(remote)}`);
  git("push -q origin main:feat");
  git("fetch -q origin");
  commit("second");
  // A LOCAL branch literally named "origin/feat" at the newer commit: a bare
  // `git checkout origin/feat` would pick this one.
  git("branch origin/feat HEAD");

  await checkoutRemoteDetached(root, "origin", "feat");
  expect(git("rev-parse HEAD").trim()).toBe(first);
  expect(git("branch --show-current").trim()).toBe(""); // detached
});

test("deleteRemoteBranch removes the ref ON the remote", async () => {
  const remote = bareRemote("e");
  commit("one");
  git(`remote add origin ${JSON.stringify(remote)}`);
  git("push -q origin main");
  git("push -q origin main:doomed");

  await deleteRemoteBranch(root, "origin", "doomed");
  expect(git("branch", remote)).not.toContain("doomed");
  expect(git("branch", remote)).toContain("main");
});

test("deleteRemoteTag removes the tag on the remote and keeps the local one", async () => {
  const remote = bareRemote("f");
  commit("one");
  git("tag v1");
  git(`remote add origin ${JSON.stringify(remote)}`);
  await pushTag(root, "origin", "v1");
  expect(git("tag -l", remote).trim()).toBe("v1");

  await deleteRemoteTag(root, "origin", "v1");
  expect(git("tag -l", remote).trim()).toBe("");
  expect(git("tag -l").trim()).toBe("v1");
});

test("fetchBackground updates tracking refs and writes no FETCH_HEAD", async () => {
  const remote = bareRemote("bg");
  commit("one");
  git(`remote add origin ${JSON.stringify(remote)}`);
  git("push -q origin main");
  // A second clone advances the remote; only a fetch can see it.
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "stage-remotes-other-"));
  dirs.push(other);
  git(`clone -q ${JSON.stringify(remote)} ${JSON.stringify(other)}`, os.tmpdir());
  git("config user.email t@t", other);
  git("config user.name t", other);
  commit("two", other);
  git("push -q origin main", other);

  await fetchBackground(root);
  expect(git("rev-parse origin/main").trim()).toBe(git("rev-parse main", other).trim());
  // --no-write-fetch-head is load-bearing: a concurrent pull must not trip
  // over a background fetch's FETCH_HEAD.
  expect(fs.existsSync(path.join(root, ".git", "FETCH_HEAD"))).toBe(false);
});

test("fetchBackground on a remote-less repo is a quiet no-op", async () => {
  commit("one");
  const result = await fetchBackground(root);
  expect(result.exitCode).toBe(0);
});

test("fetchBackground fails fast at a REAL auth wall instead of prompting", async () => {
  commit("one");
  // A local HTTP server demanding Basic auth: unlike a refused connection,
  // this genuinely reaches git's credential path — without the env pins git
  // would try to read a username from /dev/tty (NOT stdin, so the runner's
  // closed stdin alone cannot stop it), which in the app would hang a tick
  // against the TUI's terminal.
  const server = Bun.serve({
    port: 0,
    fetch: () =>
      new Response("auth required", {
        status: 401,
        headers: { "WWW-Authenticate": 'Basic realm="wall"' },
      }),
  });
  try {
    git(`remote add origin http://127.0.0.1:${server.port}/repo.git`);
    // Neutralize ambient credential helpers (osxkeychain could answer, a GUI
    // helper could pop a dialog mid-test) — the empty value clears the list.
    git("config credential.helper ''");
    const started = Date.now();
    // git consults SSH_ASKPASS for HTTP credentials too (askpass=false fails),
    // then the disabled terminal — a hard 128, which throws (only exit 1, the
    // partial --all failure, is a quiet-tick outcome).
    let failure: unknown = null;
    try {
      await fetchBackground(root);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(GitError);
    // Proof the auth wall (not the network) was hit AND that the prompt was
    // constructionally refused. LC_ALL=C is pinned, so the text is stable.
    expect((failure as GitError).stderr).toContain("could not read Username");
    expect((failure as GitError).stderr).toContain("terminal prompts disabled");
    expect(Date.now() - started).toBeLessThan(10000);
  } finally {
    void server.stop(true);
  }
});

test("fastForwardBranch updates a non-checked-out branch and refuses divergence", async () => {
  const remote = bareRemote("ff");
  commit("one");
  git(`remote add origin ${JSON.stringify(remote)}`);
  git("push -q -u origin main");
  git("checkout -qb feature");
  commit("feature-work");
  git("push -q -u origin feature");
  // Someone else advances feature on the remote…
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "stage-remotes-ffother-"));
  dirs.push(other);
  git(`clone -q ${JSON.stringify(remote)} ${JSON.stringify(other)}`, os.tmpdir());
  git("config user.email t@t", other);
  git("config user.name t", other);
  git("checkout -q feature", other);
  commit("remote-advance", other);
  git("push -q origin feature", other);
  // …while we sit back on main with feature merely BEHIND.
  git("checkout -q main");
  git("fetch -q origin");

  await fastForwardBranch(root, { name: "feature", isHead: false }, "origin", "feature");
  expect(git("rev-parse feature").trim()).toBe(git("rev-parse origin/feature").trim());
  expect(git("branch --show-current").trim()).toBe("main"); // never checked out

  // Diverge feature locally: fetch must REFUSE the non-ff ref update.
  git("checkout -q feature");
  fs.appendFileSync(path.join(root, "f.txt"), "local\n");
  git("commit -qam local-divergence");
  git("checkout -q main");
  const tip = git("rev-parse feature").trim();
  let failure: unknown = null;
  try {
    await fastForwardBranch(root, { name: "feature", isHead: false }, "origin", "feature");
  } catch (error) {
    failure = error;
  }
  expect(failure).not.toBeNull();
  expect(git("rev-parse feature").trim()).toBe(tip); // untouched
});

test("pushTag publishes to the NAMED remote, not a hardcoded origin", async () => {
  const origin = bareRemote("g1");
  const fork = bareRemote("g2");
  commit("one");
  git("tag v2");
  git(`remote add origin ${JSON.stringify(origin)}`);
  git(`remote add fork ${JSON.stringify(fork)}`);

  await pushTag(root, "fork", "v2");
  expect(git("tag -l", fork).trim()).toBe("v2");
  expect(git("tag -l", origin).trim()).toBe("");
});

test("remote branch sort: date is newest first, alphabetical is refname order", async () => {
  git("commit -q --allow-empty -m base");
  git(`remote add origin ${JSON.stringify(root)}`);
  // Explicit committer dates: same-second commits tie and fall back to
  // refname, which would make the two orders identical and the test hollow.
  const at = (when: string, message: string) =>
    execSync(`git commit -q --allow-empty -m ${message}`, {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when },
    });
  at("2026-01-02T00:00:00Z", "alpha-work");
  git("update-ref refs/remotes/origin/alpha HEAD");
  at("2026-01-03T00:00:00Z", "zulu-work");
  git("update-ref refs/remotes/origin/zulu HEAD");
  at("2026-01-04T00:00:00Z", "mid-work");
  git("update-ref refs/remotes/origin/mid HEAD");

  const names = async (sort: "date" | "alphabetical" | undefined) =>
    (await loadRemotes(root, sort))[0]!.branches.map((branch) => branch.name);

  expect(await names("date")).toEqual(["mid", "zulu", "alpha"]);
  expect(await names("alphabetical")).toEqual(["alpha", "mid", "zulu"]);
  // Default stays what every existing caller already got.
  expect(await names(undefined)).toEqual(await names("date"));
});
