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
  fetchRemote,
  pushTag,
  removeRemote,
  renameRemote,
  setRemoteUrl,
} from "./mutations";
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
  git(`remote add -- a ${JSON.stringify(remote)}`);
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
