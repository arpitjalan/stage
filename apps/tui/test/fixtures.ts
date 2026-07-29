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
  const git = (args: string, env?: Record<string, string>) =>
    execSync(`git ${args}`, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: env ? { ...process.env, ...env } : process.env,
    });
  git("init -q -b main");
  git("config user.email test@example.com");
  git("config user.name Test");
  git("config commit.gpgsign false");
  const write = (relative: string, content: string) => {
    const absolute = path.join(root, relative);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content);
  };
  return {
    root,
    git,
    write,
    dispose: () => fs.rmSync(parent, { recursive: true, force: true }),
  };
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

/** Base history: one committed file, ready for staged/unstaged mutations. */
export function seedBasicRepo(repo: FixtureRepo) {
  repo.write(
    "src/app.ts",
    ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel"]
      .map((word) => `const ${word} = 1;`)
      .join("\n") + "\n",
  );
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
