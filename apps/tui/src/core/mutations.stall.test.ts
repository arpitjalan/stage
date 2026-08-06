/**
 * Golden tests for the stalled-write watchdog, against real git.
 *
 * The blocker is a `gpg.program` stub that sleeps: git spawns it to sign and
 * then waits forever, which is exactly what a LOCKED gpg agent does to a
 * commit — and it needs no gnupg, so this runs anywhere the suite does.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  activeWriteLabel,
  commit,
  mergeBranch,
  stageAll,
  unstageAll,
  subscribeStalledWrite,
  type StalledWrite,
} from "./mutations";
import { logAction } from "./cmdlog";
import { isGitAbortError } from "./gitRunner";
import { readRepoActivity } from "./repo";

/** The gate scales harness waits by this under contention (test-parallel.sh);
 *  an app-level real-time budget an assertion depends on must scale with it. */
const WAIT_SCALE = Math.max(1, Number(process.env["STAGE_TEST_WAIT_SCALE"] ?? "1") || 1);

let root: string;
const git = (args: string) => execSync(`git ${args}`, { cwd: root, encoding: "utf8" });

/** The blocking stub's own pid file — how the descendant kill is proven. */
const pidFile = () => path.join(root, "signer.pid");

/**
 * Point git's signing at a stub that records its pid and then blocks (or, with
 * `sleepSeconds` short and `succeed`, answers late with a well-formed fake
 * signature: git accepts any bytes as long as the status fd says SIG_CREATED).
 */
function useStubSigner({ sleepSeconds = 300, succeed = false } = {}) {
  const script = path.join(root, "signer.sh");
  fs.writeFileSync(
    script,
    [
      "#!/bin/sh",
      `echo $$ > ${JSON.stringify(pidFile())}`,
      // exec for the blocking variant: the recorded pid then IS the sleeping
      // process, so a failed group kill cannot strand a `sleep` this suite has
      // no handle on.
      `${succeed ? "" : "exec "}sleep ${sleepSeconds}`,
      ...(succeed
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
        : []),
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  git(`config gpg.program ${JSON.stringify(script)}`);
  git("config commit.gpgsign true");
  git("config user.signingkey ABCD1234");
}

/** Wait until the stub signer has actually started (its pid file appears). */
async function signerPid(): Promise<number> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (fs.existsSync(pidFile())) {
      const pid = Number(fs.readFileSync(pidFile(), "utf8").trim());
      if (Number.isInteger(pid) && pid > 0) {
        return pid;
      }
    }
    await Bun.sleep(25);
  }
  throw new Error("the stub signer never started");
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Collect stall notifications for the duration of one test. */
function watchStalls() {
  const seen: (StalledWrite | null)[] = [];
  const unsubscribe = subscribeStalledWrite((stall) => seen.push(stall));
  return {
    seen,
    unsubscribe,
    /** The pending stall, once the watchdog has reported one. */
    async next(): Promise<StalledWrite> {
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const stall = seen.find((entry) => entry !== null);
        if (stall) {
          return stall;
        }
        await Bun.sleep(25);
      }
      throw new Error("no stall was reported");
    },
  };
}

let stalls: ReturnType<typeof watchStalls>;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "stage-stall-test-"));
  git("init -q -b main");
  git("config user.email t@t");
  git("config user.name t");
  git("config commit.gpgsign false");
  fs.writeFileSync(path.join(root, "f.txt"), "one\n");
  git("add -A");
  git("commit -qm initial");
  // Short enough that a blocked write is reported inside a test's patience,
  // long enough that an ordinary write never trips it on a loaded machine.
  process.env["STAGE_STALL_MS"] = "300";
  stalls = watchStalls();
});

afterEach(async () => {
  stalls.unsubscribe();
  // Never leave a blocked signer behind, whatever the test did.
  if (fs.existsSync(pidFile())) {
    const pid = Number(fs.readFileSync(pidFile(), "utf8").trim());
    if (Number.isInteger(pid) && pid > 0 && alive(pid)) {
      try {
        // Direct, never `-pid`: git children stay in OUR process group (a group
        // of their own would cost them the controlling terminal), so a negative
        // pid here names some unrelated group or nothing at all.
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
  delete process.env["STAGE_STALL_MS"];
  fs.rmSync(root, { recursive: true, force: true });
});

describe("the stalled-write watchdog", () => {
  test("a blocked write is reported, and the abort kills the signer WITH it", async () => {
    useStubSigner();
    fs.appendFileSync(path.join(root, "f.txt"), "two\n");
    await stageAll(root);
    logAction("committing");
    const pending = commit(root, "signed commit");

    const stall = await stalls.next();
    expect(stall.label).toBe("committing");
    const pid = await signerPid();
    expect(alive(pid)).toBe(true);

    await stall.abort();
    // The whole point of killing git's DESCENDANTS: killing git alone ORPHANS
    // the signer, which keeps holding its passphrase prompt forever.
    //
    // Asserted WITHOUT waiting, because the abort resolves on the kill LANDING
    // rather than on the signal being sent: the signer unlock spawns a second
    // gpg the moment it does, and gpg-agent serializes pinentry — a client
    // asking while the killed one still held that lock would block inside a
    // BLOCKING spawnSync, with the renderer already suspended.
    expect(alive(pid)).toBe(false);

    // The queue reports the user's cancellation, not git's exit code.
    const error = await pending.then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(isGitAbortError(error)).toBe(true);

    // Nothing was committed, nothing was left locked, and git still works.
    expect(git("log --oneline").trim().split("\n")).toHaveLength(1);
    expect(fs.existsSync(path.join(root, ".git", "index.lock"))).toBe(false);
    expect(git("status --porcelain")).toContain("f.txt");
    // And the stall is retracted once the write settles.
    expect(stalls.seen.at(-1)).toBeNull();
  }, 30_000);

  test("the queue names the write it is running, and nothing while idle", async () => {
    // The signer unlock reads this before handing the terminal to gpg: a
    // second gpg asking an agent that still holds the first one's pinentry
    // would block inside a BLOCKING spawnSync, freezing the whole TUI.
    expect(activeWriteLabel()).toBeNull();
    useStubSigner();
    fs.appendFileSync(path.join(root, "f.txt"), "two\n");
    await stageAll(root);
    expect(activeWriteLabel()).toBeNull();
    logAction("committing");
    const pending = commit(root, "signed commit");

    const stall = await stalls.next();
    expect(activeWriteLabel()).toBe("committing");

    await stall.abort();
    await pending.catch(() => undefined);
    expect(activeWriteLabel()).toBeNull();
  }, 30_000);

  test("the queue recovers: a write queued behind the aborted one still runs", async () => {
    useStubSigner();
    fs.appendFileSync(path.join(root, "f.txt"), "two\n");
    await stageAll(root);
    logAction("committing");
    const blocked = commit(root, "signed commit");
    // Queued while the first write is still blocking — this is the failure the
    // watchdog exists for: without an abort it would never start.
    const behind = stageAll(root);

    const stall = await stalls.next();
    await stall.abort();
    await blocked.catch(() => undefined);

    await behind;
    // Turn signing off the way a user would after aborting, and commit for real.
    git("config commit.gpgsign false");
    await commit(root, "second commit");
    expect(git("log --oneline").trim().split("\n")).toHaveLength(2);
  }, 30_000);

  test("an interrupted merge leaves the paused state stage already models", async () => {
    git("checkout -q -b feature");
    fs.writeFileSync(path.join(root, "g.txt"), "feature\n");
    git("add -A");
    git("commit -qm feature");
    git("checkout -q main");
    fs.writeFileSync(path.join(root, "h.txt"), "main\n");
    git("add -A");
    git("commit -qm main");
    useStubSigner();

    logAction("merging");
    const pending = mergeBranch(root, "feature", "no-ff");
    const stall = await stalls.next();
    expect(stall.label).toBe("merging");
    await stall.abort();
    await pending.catch(() => undefined);

    // A paused merge, not damage: MERGE_HEAD is the marker readRepoActivity
    // reads, so the existing continue/abort verbs own the recovery.
    expect(fs.existsSync(path.join(root, ".git", "MERGE_HEAD"))).toBe(true);
    expect(readRepoActivity(path.join(root, ".git"))).toBe("merging");
    expect(git("status --porcelain")).toBeDefined();
    execSync("git merge --abort", { cwd: root });
    expect(readRepoActivity(path.join(root, ".git"))).toBe("normal");
  }, 30_000);

  test("an aborted unstage does NOT fall through to its index-wiping fallback", async () => {
    // core.fsmonitor is git's own hook for index refreshes, and a sleeping one
    // blocks `git reset` the way a locked agent blocks a commit. What makes
    // this write different: it HAS a next step (`git rm -r --cached -- .`, for
    // repos with no commits), and the kill reaches processes, not the task
    // around them — so without a guard the user's abort would stage a deletion
    // of every tracked file.
    fs.appendFileSync(path.join(root, "f.txt"), "two\n");
    git("add -A");
    const monitor = path.join(root, "fsmonitor.sh");
    fs.writeFileSync(
      monitor,
      "#!/bin/sh\necho $$ > " + JSON.stringify(pidFile()) + "\nexec sleep 300\n",
      {
        mode: 0o755,
      },
    );
    git(`config core.fsmonitor ${JSON.stringify(monitor)}`);

    logAction("unstaging");
    const pending = unstageAll(root);
    const stall = await stalls.next();
    expect(stall.label).toBe("unstaging");
    await stall.abort();

    const error = await pending.then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(isGitAbortError(error)).toBe(true);
    // Unblock the reads below — the hook would stall them too.
    git("config --unset core.fsmonitor");
    // Still STAGED, not staged as deleted: the abort left the index alone.
    expect(git("diff --cached --name-status").trim()).toBe("M\tf.txt");
    expect(git("ls-files").trim()).toContain("f.txt");
  }, 30_000);

  test(
    "a write that settles inside the budget reports no stall at all",
    async () => {
      // Waiting PAST the budget is the assertion: a healthy write must disarm its
      // own watchdog, or every completed stage pops a modal a second later.
      //
      // The budget is SCALED like the harness's waits: this is the one stall test
      // whose assertion needs the write to finish INSIDE it, so a loaded box makes
      // a plain `git add` outrun a fixed 1s and the watchdog fires legitimately —
      // measured failing at 1,698ms under a 16-shard run, green alone.
      const budget = 1000 * WAIT_SCALE;
      process.env["STAGE_STALL_MS"] = String(budget);
      fs.appendFileSync(path.join(root, "f.txt"), "two\n");
      logAction("staging");
      await stageAll(root);
      await Bun.sleep(budget * 1.5);
      expect(stalls.seen).toEqual([]);
    },
    30_000 * WAIT_SCALE,
  );

  test("a write that unblocks by itself retracts its own stall", async () => {
    // The modal's auto-dismiss rests on this: the user unlocks the agent
    // elsewhere, git finishes, and nothing is left to answer.
    useStubSigner({ sleepSeconds: 1, succeed: true });
    fs.appendFileSync(path.join(root, "f.txt"), "two\n");
    await stageAll(root);
    logAction("committing");
    const pending = commit(root, "signed commit");

    await stalls.next();
    await pending;
    expect(stalls.seen.at(-1)).toBeNull();
    expect(git("cat-file -p HEAD")).toContain("gpgsig");
  }, 30_000);
});
