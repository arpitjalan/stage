/**
 * Golden tests for the signing-agent unlock, against real git.
 *
 * No gnupg anywhere: a `gpg.program` stub stands in for the signer (one that
 * answers = an agent that unlocked, one that exits non-zero = a refused
 * passphrase), and a sibling `gpg-connect-agent` stub records the tty repoint.
 * Both write to one log, so the ORDER of the handover and the environment it
 * carries are assertable without a passphrase prompt in sight.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { clearSignerAvailability, planSignerUnlock, readSigningSetup } from "./signer";

let root: string;
let binDir: string;
const git = (args: string) => execSync(`git ${args}`, { cwd: root, encoding: "utf8" });

/** Everything the stubs recorded, one line per invocation. */
const logFile = () => path.join(binDir, "handover.log");
const handoverLog = () =>
  fs.existsSync(logFile()) ? fs.readFileSync(logFile(), "utf8").trim().split("\n") : [];

function writeStub(name: string, body: string[]) {
  const file = path.join(binDir, name);
  fs.writeFileSync(file, ["#!/bin/sh", ...body, ""].join("\n"), { mode: 0o755 });
  return file;
}

/**
 * Point git's signing at a stub gpg. `answer` emits a well-formed fake
 * signature (git accepts any bytes once the status fd says SIG_CREATED);
 * otherwise it fails the way a cancelled passphrase prompt does.
 */
function useStubSigner({ answer = true, agentConnect = true } = {}) {
  const record = (tag: string) =>
    `echo "${tag} GPG_TTY=\${GPG_TTY:-unset} $*" >> ${JSON.stringify(logFile())}`;
  const gpg = writeStub("gpg", [
    record("sign"),
    ...(answer
      ? [
          // Trap + explicit exit: git can stop reading before the last line,
          // and an untrapped SIGPIPE would fail a signature it already has
          // (flows.stall.test.tsx carries the full reasoning).
          "trap '' PIPE",
          'echo "[GNUPG:] SIG_CREATED B" >&2',
          "echo '-----BEGIN PGP SIGNATURE-----'",
          "echo",
          "echo 'aGVsbG8K'",
          "echo '-----END PGP SIGNATURE-----'",
          "exit 0",
        ]
      : ['echo "gpg: signing failed: Operation cancelled" >&2', "exit 2"]),
  ]);
  if (agentConnect) {
    // The sibling git's own installation would ship — resolved beside the
    // configured program, never off PATH.
    writeStub("gpg-connect-agent", [record("connect")]);
  }
  git(`config gpg.program ${JSON.stringify(gpg)}`);
  git("config commit.gpgsign true");
  git("config user.signingkey ABCD1234");
}

const FAKE_TTY = "/dev/ttys999";

/** The env this file OWNS, restored between tests. */
const ISOLATION = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "STAGE_SIGN_TIMEOUT_MS"] as const;
let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  savedEnv = Object.fromEntries(ISOLATION.map((name) => [name, process.env[name]]));
  // readSigningSetup reads the MERGED config (system + global + local), exactly
  // as git does — so without this a contributor whose own ~/.gitconfig signs
  // (i.e. everyone this feature is for) answers these tests instead of the
  // fixture: a global gpg.format=ssh alone turns most of them into refusals.
  process.env["GIT_CONFIG_GLOBAL"] = "/dev/null";
  process.env["GIT_CONFIG_NOSYSTEM"] = "1";
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "stage-unlock-test-"));
  // The stubs live OUTSIDE the worktree: this suite asserts that the unlock
  // leaves `git status` untouched, and an untracked stub would be the only
  // thing in it.
  binDir = path.join(home, "bin");
  fs.mkdirSync(binDir);
  root = path.join(home, "repo");
  fs.mkdirSync(root);
  git("init -q -b main");
  git("config user.email t@t");
  git("config user.name t");
  clearSignerAvailability();
});

afterEach(() => {
  clearSignerAvailability();
  for (const name of ISOLATION) {
    const saved = savedEnv[name];
    if (saved === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = saved;
    }
  }
});

function seedCommit() {
  fs.writeFileSync(path.join(root, "f.txt"), "one\n");
  git("add -A");
  git("-c commit.gpgsign=false commit -qm initial");
}

/** Resolve the plan and, when it is not a refusal, perform the handover. */
async function unlock(tty: string | null = FAKE_TTY) {
  const plan = await planSignerUnlock(root, { tty });
  return "status" in plan ? plan : plan.run();
}

describe("unlocking the signing agent", () => {
  test("signs through git's own config and touches no ref, index or worktree", async () => {
    seedCommit();
    fs.writeFileSync(path.join(root, "f.txt"), "two\n");
    git("add -A");
    useStubSigner();
    const head = git("rev-parse HEAD").trim();
    const status = git("status --porcelain");
    const refs = git("show-ref");

    expect(await unlock()).toEqual({ status: "unlocked" });

    // The whole point of commit-tree: the object exists, nothing else moved.
    expect(git("rev-parse HEAD").trim()).toBe(head);
    expect(git("status --porcelain")).toBe(status);
    expect(git("show-ref")).toBe(refs);
    expect(handoverLog().some((line) => line.startsWith("sign "))).toBe(true);
  });

  test("a signer that says no leaves everything untouched too", async () => {
    seedCommit();
    useStubSigner({ answer: false });
    const head = git("rev-parse HEAD").trim();
    const status = git("status --porcelain");

    const result = await unlock();
    expect(result.status).toBe("failed");
    expect("reason" in result && result.reason).toContain("signer not unlocked");
    expect(git("rev-parse HEAD").trim()).toBe(head);
    expect(git("status --porcelain")).toBe(status);
  });

  test("the handover carries GPG_TTY, and repoints the agent BEFORE signing", async () => {
    // The two facts that took longest to establish. Without GPG_TTY the signing
    // step dies with "Inappropriate ioctl for device"; without the
    // updatestartuptty call the agent aims pinentry at whichever tty happened
    // to start it, which may be a closed session.
    seedCommit();
    useStubSigner();

    expect(await unlock()).toEqual({ status: "unlocked" });

    const log = handoverLog();
    expect(log[0]).toContain("connect ");
    expect(log[0]).toContain("updatestartuptty /bye");
    expect(log[1]).toContain("sign ");
    for (const line of log) {
      expect(line).toContain(`GPG_TTY=${FAKE_TTY}`);
    }
  });

  test("with no gpg-connect-agent beside it, the signing step still runs", async () => {
    seedCommit();
    useStubSigner({ agentConnect: false });
    // And none on PATH either — a real one would start this box's real
    // gpg-agent, which a test must never do. git stays reachable by symlink.
    const pathDir = path.join(binDir, "..", "path");
    fs.mkdirSync(pathDir);
    fs.symlinkSync(Bun.which("git") ?? "/usr/bin/git", path.join(pathDir, "git"));
    const realPath = process.env["PATH"];
    process.env["PATH"] = pathDir;
    try {
      expect(await unlock()).toEqual({ status: "unlocked" });
    } finally {
      process.env["PATH"] = realPath;
    }
    expect(handoverLog().some((line) => line.startsWith("sign "))).toBe(true);
  });

  test("with no signing configured, nothing is spawned", async () => {
    seedCommit();
    useStubSigner();
    // A signer program is configured, but nothing here asks git to sign.
    git("config --unset commit.gpgsign");
    git("config --unset user.signingkey");

    expect(await unlock()).toEqual({
      status: "refused",
      reason: "signing is not configured — nothing to unlock",
    });
    expect(handoverLog()).toEqual([]);
  });

  test("ssh signing refuses instead of pretending", async () => {
    seedCommit();
    useStubSigner();
    git("config gpg.format ssh");

    const result = await unlock();
    expect(result.status).toBe("refused");
    expect("reason" in result && result.reason).toContain("ssh-add");
    expect(handoverLog()).toEqual([]);
  });

  test("a signer that isn't installed refuses instead of spawning", async () => {
    seedCommit();
    useStubSigner();
    git(`config gpg.program ${JSON.stringify(path.join(binDir, "not-here"))}`);

    const result = await unlock();
    expect(result.status).toBe("refused");
    expect("reason" in result && result.reason).toContain("not found");
    expect(handoverLog()).toEqual([]);
  });

  test("with no terminal to hand over, it refuses rather than spawning blind", async () => {
    seedCommit();
    useStubSigner();

    const result = await unlock(null);
    expect(result.status).toBe("refused");
    expect("reason" in result && result.reason).toContain("no terminal");
    expect(handoverLog()).toEqual([]);
  });

  test("a repo with no commit yet signs against the empty tree", async () => {
    useStubSigner();

    expect(await unlock()).toEqual({ status: "unlocked" });
    // Still unborn: the unlock parents nothing and moves nothing.
    expect(() => git("rev-parse HEAD")).toThrow();
    expect(handoverLog().some((line) => line.startsWith("sign "))).toBe(true);
  });

  test("a valueless commit.gpgsign is git's implicit true, an empty one is false", async () => {
    // `[commit]\n\tgpgsign` with no `= true` is how git itself spells true
    // (git_parse_maybe_bool: no value ⇒ true), and a repo written that way
    // signs every commit — so reading it as "not configured" would refuse the
    // unlock to exactly the user who needs it. An EMPTY value is the opposite.
    seedCommit();
    useStubSigner();
    git("config --unset commit.gpgsign");
    git("config --unset user.signingkey");
    fs.appendFileSync(path.join(root, ".git", "config"), "[commit]\n\tgpgsign\n");
    // git's own reading of the same bytes, so this can't drift from it.
    expect(git("config --type=bool commit.gpgsign").trim()).toBe("true");

    expect((await readSigningSetup(root)).configured).toBe(true);
    expect(await unlock()).toEqual({ status: "unlocked" });

    git("config commit.gpgsign ''");
    expect(git("config --type=bool commit.gpgsign").trim()).toBe("false");
    expect((await readSigningSetup(root)).configured).toBe(false);
  });

  test("a signer that never answers is cut loose instead of freezing the TUI", async () => {
    // The handover blocks the event loop with the renderer suspended: no
    // keypress, no watchdog, no modal. Unbounded, a pinentry drawn on a tty
    // nobody is looking at (the agent's cached startup tty) is a TUI only
    // ctrl+c can leave — with the typed commit message inside it.
    seedCommit();
    useStubSigner();
    writeStub("gpg", ["exec sleep 30"]);
    process.env["STAGE_SIGN_TIMEOUT_MS"] = "300";

    const result = await unlock();
    expect(result.status).toBe("failed");
    expect("reason" in result && result.reason).toContain("did not answer");
  });

  test("a signing key alone counts as configured (commit.gpgsign off)", async () => {
    seedCommit();
    useStubSigner();
    git("config commit.gpgsign false");

    const setup = await readSigningSetup(root);
    expect(setup.configured).toBe(true);
    expect(await unlock()).toEqual({ status: "unlocked" });
  });
});
