/**
 * Real-git fixture repo builders shared by the in-process harness and the
 * PTY smoke tests.
 */

import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface FixtureRepo {
  root: string;
  /** `env` exists for GIT_COMMITTER_DATE: git timestamps are second-granular,
   *  so two commits seeded back to back TIE on any date sort. */
  git: (args: string, env?: Record<string, string>) => string;
  write: (relative: string, content: string) => void;
  dispose: () => void;
}

const runGit = (cwd: string, args: string, env?: Record<string, string>) =>
  execSync(`git ${args}`, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: env ? { ...process.env, ...env } : process.env,
  });

/**
 * Seeded repos are built ONCE per process and copied per test: `git init` plus
 * config costs ~133ms of subprocess spawning and the basic seed another ~81ms,
 * against ~0.6ms to copy the result. Still real git — the template is built by
 * the real binary, and nothing git writes under .git records an absolute path,
 * so a copy is a working repo rather than a reconstruction of one.
 */
const templates = new Map<string, string>();

function templateFor(kind: "bare" | "basic"): string {
  const hit = templates.get(kind);
  if (hit !== undefined) return hit;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `stage-tpl-${kind}-`));
  runGit(dir, "init -q -b main");
  runGit(dir, "config user.email test@example.com");
  runGit(dir, "config user.name Test");
  runGit(dir, "config commit.gpgsign false");
  if (kind === "basic") {
    writeInto(dir, "src/app.ts", BASIC_APP_TS);
    writeInto(dir, "README.md", "# fixture\n");
    runGit(dir, "add -A");
    runGit(dir, 'commit -qm "initial commit"');
  }
  templates.set(kind, dir);
  return dir;
}

process.on("exit", () => {
  for (const dir of templates.values()) fs.rmSync(dir, { recursive: true, force: true });
});

function writeInto(root: string, relative: string, content: string) {
  const absolute = path.join(root, relative);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content);
}

/** Timestamps come along so the copied index still matches its worktree — git
 *  would otherwise re-hash every entry to decide the tree is clean. */
function copyTemplate(kind: "bare" | "basic", root: string) {
  fs.cpSync(templateFor(kind), root, { recursive: true, preserveTimestamps: true });
}

/** Repos that have not been touched since creation, so a seed may still be
 *  served by swapping in a template instead of running git. */
const untouched = new WeakMap<FixtureRepo, { pristine: boolean }>();

/**
 * A throwaway repo with deterministic identity/config for fixtures. `name`
 * fixes the repo directory's BASENAME (inside a fresh temp parent) — for the
 * tests where the basename is the thing under test: it is what the
 * recent-repos picker's first column shows, and two repos may share one.
 */
export function createFixtureRepo(name?: string): FixtureRepo {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "stage-tui-test-"));
  const root = name === undefined ? parent : path.join(parent, name);
  if (name !== undefined) {
    fs.mkdirSync(root);
  }
  const state = { pristine: true };
  copyTemplate("bare", root);
  const git = (args: string, env?: Record<string, string>) => {
    state.pristine = false;
    return runGit(root, args, env);
  };
  const write = (relative: string, content: string) => {
    state.pristine = false;
    writeInto(root, relative, content);
  };
  const repo: FixtureRepo = {
    root,
    git,
    write,
    dispose: () => fs.rmSync(parent, { recursive: true, force: true }),
  };
  untouched.set(repo, state);
  return repo;
}

/** One commit writing a file — replaces the copy-pasted write/add/commit blocks. */
export function seedCommit(repo: FixtureRepo, file: string, content: string, message: string) {
  repo.write(file, content);
  repo.git("add -A");
  repo.git(`commit -qm "${message}"`);
}

/**
 * Turn on ssh commit signing (gpg may not be installed anywhere this suite
 * runs; ssh-keygen is stock and needs no agent). Commits seeded AFTER this call
 * verify as `G` with signer "probe@stage". The key lives outside the worktree
 * so `add -A` cannot commit it, and the fixture's own dispose removes it.
 */
export function seedSshSigning(repo: FixtureRepo) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stage-signing-"));
  const key = path.join(dir, "key");
  execSync(`ssh-keygen -t ed25519 -N "" -f ${JSON.stringify(key)} -C probe@stage`, {
    stdio: "ignore",
  });
  const allowedSigners = path.join(dir, "allowed_signers");
  fs.writeFileSync(allowedSigners, `probe@stage ${fs.readFileSync(`${key}.pub`, "utf8").trim()}\n`);
  repo.git("config gpg.format ssh");
  repo.git(`config user.signingkey ${JSON.stringify(`${key}.pub`)}`);
  repo.git(`config gpg.ssh.allowedSignersFile ${JSON.stringify(allowedSigners)}`);
  repo.git("config commit.gpgsign true");
  const disposeRepo = repo.dispose;
  repo.dispose = () => {
    fs.rmSync(dir, { recursive: true, force: true });
    disposeRepo();
  };
}

/**
 * Tag `ref` (default HEAD); a message makes it annotated. Simple names and
 * messages only — repo.git interpolates into a shell, so anything adversarial
 * belongs in a core test seeded through createTag() instead.
 */
export function seedTag(repo: FixtureRepo, name: string, message?: string, ref = "HEAD") {
  repo.git(message ? `tag -a ${name} -m "${message}" ${ref}` : `tag ${name} ${ref}`);
}

/**
 * A bare repo registered on the fixture as remote `name`, returned as its
 * path. -b main keeps its HEAD machine-independent (CI runners default to
 * master). Removed by the fixture's own dispose, so tests can't leak it.
 */
export function seedBareRemote(repo: FixtureRepo, name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `stage-bare-${name}-`));
  execSync(`git init -q -b main --bare ${JSON.stringify(dir)}`);
  repo.git(`remote add ${name} ${JSON.stringify(dir)}`);
  const disposeRepo = repo.dispose;
  repo.dispose = () => {
    fs.rmSync(dir, { recursive: true, force: true });
    disposeRepo();
  };
  return dir;
}

let configHomeClaims = 0;

/**
 * Sandbox XDG_CONFIG_HOME in a fresh temp dir (config and state reads/writes
 * stay out of the real ~/.config). Returns the cleanup that restores the
 * previous value.
 */
export function claimTempConfigHome(prefix = "stage-xdg-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = dir;
  configHomeClaims += 1;
  return () => {
    configHomeClaims -= 1;
    if (previous === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = previous;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  };
}

/** True while a claim above is live. The harness pins a sandbox for EVERY
 *  launch (recording the open repo into state.json fires on every Session
 *  mount), and must not shadow the dir a test claimed for its own assertions. */
export function configHomeClaimed() {
  return configHomeClaims > 0;
}

/**
 * Sandbox XDG_CACHE_HOME in a fresh temp dir (per-repo trust grants / caches
 * stay out of the real ~/.cache) — an exact mirror of claimTempConfigHome
 * swapping the cache-home var. Returns the cleanup that restores it.
 */
export function claimTempCacheHome(prefix = "stage-cache-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const previous = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = dir;
  return () => {
    if (previous === undefined) {
      delete process.env.XDG_CACHE_HOME;
    } else {
      process.env.XDG_CACHE_HOME = previous;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  };
}

const BASIC_APP_TS =
  ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel"]
    .map((word) => `const ${word} = 1;`)
    .join("\n") + "\n";

/** Base history: one committed file, ready for staged/unstaged mutations. */
export function seedBasicRepo(repo: FixtureRepo) {
  // An untouched repo holds nothing but the bare template, so the seeded
  // template can replace it wholesale. Anything already written or committed
  // takes the real path — the swap would discard it.
  const state = untouched.get(repo);
  if (state?.pristine === true) {
    fs.rmSync(repo.root, { recursive: true, force: true });
    fs.mkdirSync(repo.root, { recursive: true });
    copyTemplate("basic", repo.root);
    state.pristine = false;
    return;
  }
  repo.write("src/app.ts", BASIC_APP_TS);
  repo.write("README.md", "# fixture\n");
  repo.git("add -A");
  repo.git('commit -qm "initial commit"');
}

/** Leave the repo mid-merge with README.md conflicted (UU). */
export function seedMergeConflict(repo: FixtureRepo) {
  repo.git("checkout -qb side");
  repo.write("README.md", "# fixture SIDE\n");
  repo.git('commit -qam "side edit"');
  repo.git("checkout -q main");
  repo.write("README.md", "# fixture MAIN\n");
  repo.git('commit -qam "main edit"');
  try {
    repo.git("merge side");
  } catch {
    // Expected: the merge conflicts and leaves MERGE_HEAD.
  }
}
