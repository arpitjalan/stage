import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadSubmodules } from "./submodules";
import {
  addSubmodule,
  drainMutations,
  initSubmodule,
  removeSubmodule,
  setSubmoduleUrl,
  updateSubmodule,
} from "./mutations";

let root: string;
let subSource: string;
let extras: string[] = [];
// File-protocol submodule clones refuse unless protocol.file.allow=always. The
// GIT_CONFIG_* triple reaches every child git (including the clone subprocess);
// bun's execSync does NOT reflect runtime process.env mutations, so pass it
// explicitly here — the app's mutations (Bun.spawn) read the live process.env
// set in beforeEach and need no such help.
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "protocol.file.allow",
  GIT_CONFIG_VALUE_0: "always",
};
const git = (args: string, cwd = root) =>
  execSync(`git ${args}`, { cwd, encoding: "utf8", env: GIT_ENV });

/** A throwaway repo with one commit, cleaned up with the fixture. */
function makeRepo(prefix: string, seedFile = "s.txt"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  extras.push(dir);
  git("init -q -b main", dir);
  git("config user.email t@t", dir);
  git("config user.name t", dir);
  fs.writeFileSync(path.join(dir, seedFile), "one\n");
  git("add -A", dir);
  git("commit -q -m seed", dir);
  return dir;
}

beforeEach(() => {
  // File-protocol submodule clones refuse unless protocol.file.allow=always.
  // LOCAL config does NOT reach the clone subprocess; the GIT_CONFIG_* env
  // triple does (it is inherited by every child git, including the app's
  // mutation spawns, which run through process.env).
  process.env["GIT_CONFIG_COUNT"] = "1";
  process.env["GIT_CONFIG_KEY_0"] = "protocol.file.allow";
  process.env["GIT_CONFIG_VALUE_0"] = "always";
  root = fs.mkdtempSync(path.join(os.tmpdir(), "stage-submodules-test-"));
  git("init -q -b main");
  git("config user.email t@t");
  git("config user.name t");
  fs.writeFileSync(path.join(root, "f.txt"), "base\n");
  git("add -A");
  git("commit -q -m base");
  subSource = makeRepo("stage-submodules-src-");
});

afterEach(async () => {
  // Let any queued mutation settle before the dir vanishes.
  await drainMutations();
  delete process.env["GIT_CONFIG_COUNT"];
  delete process.env["GIT_CONFIG_KEY_0"];
  delete process.env["GIT_CONFIG_VALUE_0"];
  fs.rmSync(root, { recursive: true, force: true });
  for (const dir of extras) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  extras = [];
});

/** `git submodule add` + a superproject commit; returns the section name. */
function addAt(subPath: string, name = subPath): string {
  git(`submodule add --name ${JSON.stringify(name)} -- ${JSON.stringify(subSource)} ${subPath}`);
  git("commit -q -m add-sub");
  return name;
}

describe("loadSubmodules", () => {
  test("a repo with no .gitmodules lists nothing", async () => {
    expect(await loadSubmodules(root)).toEqual([]);
  });

  test("one initialized submodule reads clean, with name/path/url/sha", async () => {
    addAt("vendor/lib");
    const subs = await loadSubmodules(root);
    expect(subs).toHaveLength(1);
    expect(subs[0]).toMatchObject({
      name: "vendor/lib",
      path: "vendor/lib",
      url: subSource,
      state: "clean",
    });
    expect(subs[0]!.sha).toMatch(/^[0-9a-f]{40}$/);
  });

  test("a name containing dots parses (split on the last .path/.url suffix)", async () => {
    addAt("vendor/lib", "vendor/lib.name");
    const subs = await loadSubmodules(root);
    expect(subs).toHaveLength(1);
    expect(subs[0]!.name).toBe("vendor/lib.name");
    expect(subs[0]!.path).toBe("vendor/lib");
  });

  test("a deinitialized submodule reads uninitialized", async () => {
    addAt("vendor/lib");
    git("submodule deinit --force -- vendor/lib");
    const subs = await loadSubmodules(root);
    expect(subs[0]!.state).toBe("uninitialized");
  });

  test("an advanced pointer reads modified", async () => {
    addAt("vendor/lib");
    // Commit inside the checked-out submodule: its HEAD now differs from the
    // sha the superproject records. The submodule clone has no local identity
    // (and CI runners have none globally), so set one before committing.
    const sub = path.join(root, "vendor/lib");
    git("config user.email t@t", sub);
    git("config user.name t", sub);
    fs.writeFileSync(path.join(sub, "s.txt"), "two\n");
    git("commit -q -am advance", sub);
    const subs = await loadSubmodules(root);
    expect(subs[0]!.state).toBe("modified");
  });
});

describe("submodule mutations", () => {
  test("addSubmodule writes .gitmodules and stages the gitlink", async () => {
    await addSubmodule(root, { name: "vendor/lib", path: "vendor/lib", url: subSource });
    const config = git("config --file .gitmodules --get submodule.vendor/lib.url").trim();
    expect(config).toBe(subSource);
    const staged = git("ls-files --stage -- vendor/lib");
    expect(staged.startsWith("160000 ")).toBe(true);
  });

  test("removeSubmodule (keep git dir) drops the section + gitlink, keeps .git/modules", async () => {
    const name = addAt("vendor/lib");
    await removeSubmodule(root, { path: "vendor/lib", name, deleteGitDir: false });
    // No submodule section survives.
    expect(await loadSubmodules(root)).toEqual([]);
    // The gitlink is gone from the index.
    expect(git("ls-files --stage").includes("160000")).toBe(false);
    // The module git dir survives (git's own recoverable-by-design behavior).
    expect(fs.existsSync(path.join(root, ".git/modules/vendor/lib"))).toBe(true);
  });

  test("removeSubmodule (delete git dir) also removes .git/modules/<name>", async () => {
    const name = addAt("vendor/lib");
    await removeSubmodule(root, { path: "vendor/lib", name, deleteGitDir: true });
    expect(fs.existsSync(path.join(root, ".git/modules/vendor/lib"))).toBe(false);
  });

  test("removeSubmodule (delete git dir) with a `../` name cannot escape modules/", async () => {
    // A crafted .gitmodules section named `../objects` normalizes, under
    // .git/modules/, to .git/objects — a SIBLING of modules/, still inside the
    // common dir. The path-traversal guard must refuse it: deleting the object
    // store here would be catastrophic local data loss.
    git('config --file .gitmodules submodule."../objects".path evil');
    git('config --file .gitmodules submodule."../objects".url ./nowhere');
    expect(fs.existsSync(path.join(root, ".git/objects"))).toBe(true);
    await removeSubmodule(root, { path: "evil", name: "../objects", deleteGitDir: true });
    // The object store survives — only paths strictly under modules/ are deletable.
    expect(fs.existsSync(path.join(root, ".git/objects"))).toBe(true);
  });

  test("removeSubmodule with no staged gitlink drops the config sections (no `git rm`)", async () => {
    // The already-deinitialized edge: the gitlink is gone from the index, so
    // `git rm` would fail "did not match any file(s)". removeSubmodule must
    // take the fallback branch — remove the .gitmodules section directly.
    const name = addAt("vendor/lib");
    git("rm --cached -- vendor/lib"); // drop the gitlink from the index
    expect(git("ls-files --stage -- vendor/lib").includes("160000")).toBe(false);
    await removeSubmodule(root, { path: "vendor/lib", name, deleteGitDir: false });
    // The section is gone from .gitmodules — the panel lists nothing.
    expect(await loadSubmodules(root)).toEqual([]);
  });

  test("setSubmoduleUrl rewrites .gitmodules AND syncs .git/config", async () => {
    const name = addAt("vendor/lib");
    const newUrl = "https://example.com/changed.git";
    await setSubmoduleUrl(root, { name, path: "vendor/lib", url: newUrl });
    expect(git(`config --file .gitmodules --get submodule.${name}.url`).trim()).toBe(newUrl);
    // sync copies the URL into the live config git actually fetches from.
    expect(git(`config --get submodule.${name}.url`).trim()).toBe(newUrl);
  });

  test("init then update populates a deinitialized submodule", async () => {
    addAt("vendor/lib");
    git("submodule deinit --force -- vendor/lib");
    expect((await loadSubmodules(root))[0]!.state).toBe("uninitialized");

    await initSubmodule(root, "vendor/lib");
    await updateSubmodule(root, "vendor/lib");
    const subs = await loadSubmodules(root);
    expect(subs[0]!.state).toBe("clean");
    // The working tree is repopulated with the submodule's file.
    expect(fs.existsSync(path.join(root, "vendor/lib/s.txt"))).toBe(true);
  });
});
