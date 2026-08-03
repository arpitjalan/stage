/**
 * TUI flow tests for the stalled-write modal. The blocker is a `gpg.program`
 * stub that sleeps — a real `git commit` blocked exactly the way a locked gpg
 * agent blocks it, with no gnupg anywhere in sight.
 */

import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { createFixtureRepo, launchApp, seedBasicRepo, type AppHarness } from "./harness";

let harness: AppHarness | null = null;

/** Sign with a stub that blocks, then (optionally) answers with a fake but
 *  well-formed signature — git accepts any bytes once the status fd says
 *  SIG_CREATED.
 *
 *  With `whileLocked`, the block happens only while the lock file exists —
 *  which is how a test plays "the agent got unlocked": remove the file and the
 *  NEXT signer invocation answers straight away. */
function useStubSigner(
  repo: ReturnType<typeof createFixtureRepo>,
  seconds: number,
  answer: boolean,
  whileLocked = false,
) {
  const script = path.join(repo.root, "signer.sh");
  // git stops reading the signature the moment it has what it needs, so a
  // write can land on a pipe with no reader. Untrapped that is SIGPIPE — the
  // stub dies at 141 with nothing on stderr, and git reports "gpg failed to
  // sign the data" over a signature it ALREADY read. Trapped, the write merely
  // fails, and the explicit exit keeps the status off the last echo.
  const sign = [
    "trap '' PIPE",
    'echo "[GNUPG:] SIG_CREATED B" >&2',
    "echo '-----BEGIN PGP SIGNATURE-----'",
    "echo",
    "echo 'aGVsbG8K'",
    "echo '-----END PGP SIGNATURE-----'",
    "exit 0",
  ];
  // Appended, not overwritten: an unlock spawns a SECOND signer, and cleanup
  // must be able to reach either one.
  const recordPid = `echo $$ >> ${JSON.stringify(pidFile(repo))}`;
  // Bounded by the FIXTURE REPO'S LIFE, not by `seconds` alone. A signer that
  // outlives its test keeps git parked on it, and that git holds the
  // module-global mutation queue every test file in this bun process shares —
  // one leak wedges the whole shard (2026-07-28: it took all 19 patchBuild
  // verbs down at their timeouts). dispose removes the repo, so the release is
  // automatic instead of riding on the pid sweep landing.
  const block = [
    "i=0",
    `while [ "$i" -lt ${seconds * 5} ] && [ -d ${JSON.stringify(path.join(repo.root, ".git"))} ]; do`,
    "  sleep 0.2",
    "  i=$((i + 1))",
    "done",
  ];
  // The pid is recorded INSIDE the locked branch, after the test that commits
  // this invocation to blocking: a test waits for it before releasing the lock,
  // and that ordering is what proves the blocked write is really parked in the
  // signer rather than still on its way there (where clearing the lock would
  // unblock the write the test means to leave stuck).
  const body = whileLocked
    ? [
        `if [ -f ${JSON.stringify(lockFile(repo))} ]; then`,
        `  ${recordPid}`,
        ...block.map((line) => `  ${line}`),
        // Never falls through to the signing lines below: a locked agent that
        // waited out its block answered nothing.
        "  exit 1",
        "fi",
        recordPid,
        ...(answer ? sign : []),
      ]
    : [recordPid, ...block, ...(answer ? sign : ["exit 1"])];
  fs.writeFileSync(script, ["#!/bin/sh", ...body, ""].join("\n"), { mode: 0o755 });
  if (whileLocked) {
    fs.writeFileSync(lockFile(repo), "");
  }
  // The sibling every real gnupg installation ships beside its gpg — as a
  // no-op here, because the unlock resolves it NEXT TO the configured program
  // and a PATH fallback would repoint (and start) this box's real gpg-agent.
  fs.writeFileSync(path.join(repo.root, "gpg-connect-agent"), "#!/bin/sh\nexit 0\n", {
    mode: 0o755,
  });
  repo.git(`config gpg.program ${JSON.stringify(script)}`);
  repo.git("config commit.gpgsign true");
  repo.git("config user.signingkey ABCD1234");
  // The stub is untracked noise in the worktree; ignore it so it cannot show up
  // in the files panel and shift the selection under the test.
  fs.appendFileSync(
    path.join(repo.root, ".git", "info", "exclude"),
    "signer.sh\nsigner.pid\nsigner.locked\ngpg-connect-agent\n",
  );
}

/** Present while the stub signer plays a LOCKED agent. */
const lockFile = (repo: ReturnType<typeof createFixtureRepo>) =>
  path.join(repo.root, "signer.locked");

/** One line per signer invocation, appended by the stub. */
const pidFile = (repo: ReturnType<typeof createFixtureRepo>) => path.join(repo.root, "signer.pid");

/**
 * Release the locked agent, but only once the write really is parked in its
 * signer. Without the wait, the stall (a 200ms budget) fires while git is still
 * doing its pre-signing work, and removing the lock then unblocks the ORIGINAL
 * write — which races the unlock and can commit before the abort lands.
 */
async function unlockStubAgent(app: AppHarness, repo: ReturnType<typeof createFixtureRepo>) {
  await app.waitUntil(() => fs.existsSync(pidFile(repo)), "the blocked write to reach its signer");
  fs.rmSync(lockFile(repo));
}

afterEach(async () => {
  // READ BEFORE DISPOSE: the pid file lives inside the fixture repo, which
  // dispose deletes — checking the path afterwards always found nothing, so
  // this sweep was dead code and every signer a test left blocked survived it.
  const pids = harness ? readStubPids(harness.repo) : [];
  await harness?.dispose();
  harness = null;
  delete process.env["STAGE_STALL_MS"];
  delete process.env["GPG_TTY"];
  // Never leave a blocked signer behind. Two tests end with a write still
  // parked in one on purpose (the refused unlock, the healthy-write guard), so
  // this is the normal path, not the exception.
  for (const pid of pids) {
    try {
      // The stub is IN git's group, not its own: -pid names nothing, so the
      // direct kill is the one that lands when a test ended before aborting.
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone — dispose's repo removal releases the block on its own.
    }
  }
});

/** Every signer pid this test's stub recorded, read while the repo still exists. */
function readStubPids(repo: ReturnType<typeof createFixtureRepo>): number[] {
  const file = pidFile(repo);
  if (!fs.existsSync(file)) {
    return [];
  }
  return fs
    .readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => Number(line.trim()))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

describe("a write the queue is stuck on", () => {
  test("the modal explains it, x aborts, and nothing is committed", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    useStubSigner(repo, 300, false);
    process.env["STAGE_STALL_MS"] = "200";
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    // A revert, not a commit: this is the plain case, with nothing else in the
    // modal slot (the commit editor's case is the test below).
    await harness.press("4");
    await harness.press("t");
    await harness.waitForText("Revert commit");
    await harness.press("y");

    // The stall names the operation and says what it costs everyone else.
    const stalled = await harness.waitForText("is taking a while");
    expect(stalled).toContain("reverting");
    expect(stalled).toContain("every other git action is queued behind it");
    expect(stalled).toContain("x abort it");

    await harness.press("x");
    await harness.waitForText("aborted reverting");
    await harness.waitForGone("is taking a while");
    // The abort is the whole outcome: no commit, and git's own kill exit code
    // never reaches the footer as an error.
    expect(repo.git("log --oneline").trim().split("\n")).toHaveLength(1);
    expect(harness.screen()).not.toContain("✗");
  }, 30_000);

  test("a stalled COMMIT never evicts the editor holding the message", async () => {
    // The single modal slot is the hazard: the typed message lives inside the
    // editor component, so a stall that took the slot would destroy exactly
    // what the commit controller keeps open on failure. The stall says its
    // piece in the footer and waits for the slot instead.
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    useStubSigner(repo, 300, false);
    repo.write("src/app.ts", "const changed = 1;\n");
    process.env["STAGE_STALL_MS"] = "200";
    harness = await launchApp(repo);
    await harness.waitForText("src/app.ts");

    await harness.press(" ");
    await harness.waitForText("1 staged");
    await harness.press("c");
    await harness.waitForText("Commit 1 staged file");
    await harness.type("a message worth keeping");
    await harness.press("s", { ctrl: true });

    const deferred = await harness.waitForText("committing is taking a while");
    expect(deferred).toContain("other git actions stay queued");
    // The editor and the typed message are still there.
    expect(deferred).toContain("Commit 1 staged file");
    expect(deferred).toContain("a message worth keeping");

    // Dismissing the editor frees the slot, and the abort is offered there.
    // ("x abort it" is the MODAL's line — the notice above says the rest.)
    await harness.press("ESCAPE");
    await harness.waitForText("x abort it");
    await harness.press("x");
    await harness.waitForText("aborted committing");
    expect(repo.git("log --oneline").trim().split("\n")).toHaveLength(1);
  }, 30_000);

  test("keeping the write does not throw the abort away", async () => {
    // esc is "keep waiting", not "never mind": the watchdog fires ONCE per
    // write, so a dismissal that dropped the stall would leave the queue wedged
    // with no way back to the abort. The next action asks again.
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    useStubSigner(repo, 300, false);
    process.env["STAGE_STALL_MS"] = "200";
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.press("t");
    await harness.waitForText("Revert commit");
    await harness.press("y");
    await harness.waitForText("x abort it");

    await harness.press("ESCAPE");
    const kept = await harness.waitForText("still reverting");
    expect(kept).not.toContain("x abort it");

    // Any further git action queues behind the dead write — so it re-offers the
    // abort instead of doing nothing in silence.
    await harness.press("t");
    await harness.waitForText("Revert commit");
    await harness.press("y");
    await harness.waitForText("x abort it");
    // The RE-OFFER above is this test's subject. Do not also wait on the
    // abort's notice here: the second revert queued behind the dead one
    // re-stalls ~200ms later and takes the surface back, so that wait raced
    // and failed ~1 run in 3. The abort's own notice is asserted by the
    // sibling test, where nothing is queued to overwrite it.
    await harness.press("x");
    expect(repo.git("log --oneline").trim().split("\n")).toHaveLength(1);
  }, 30_000);

  test("the modal's third answer unlocks the signer and ends the stalled write", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    // Locked while the marker exists; the unlock's own signer runs after the
    // test removes it, which is what "the user answered pinentry" looks like
    // from git's side.
    useStubSigner(repo, 300, true, true);
    process.env["STAGE_STALL_MS"] = "200";
    // The test renderer's stdin is a pipe, so stage cannot name a tty; the
    // handover honors an exported GPG_TTY exactly as it would in a shell.
    process.env["GPG_TTY"] = "/dev/ttys999";
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.press("t");
    await harness.waitForText("Revert commit");
    await harness.press("y");
    const stalled = await harness.waitForText("x abort it");
    // The offer states its cost: the stuck write is replaced, never resumed.
    expect(stalled).toContain("u unlock the signer (ends this write)");

    await unlockStubAgent(harness, repo);
    // No second press here, unlike the editor's ctrl+g: this modal's own line
    // already stated the cost, which is what a confirmation is for.
    await harness.press("u");
    const done = await harness.waitForText("signer unlocked");
    expect(done).toContain("was abandoned");
    // The stall is over: no lingering abort offer for a write that is gone.
    await harness.waitForGone("x abort it");
    // The revert never committed (the index it staged is the abort's own
    // aftermath, which arc 2 already covers).
    expect(repo.git("log --oneline").trim().split("\n")).toHaveLength(1);
  }, 30_000);

  test("ctrl+g in the commit editor unlocks and the typed message survives", async () => {
    // The whole point of the arc: the editor is never unmounted for the
    // handover, so re-submitting is one keypress with the message intact.
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    useStubSigner(repo, 300, true, true);
    repo.write("src/app.ts", "const changed = 1;\n");
    process.env["STAGE_STALL_MS"] = "200";
    process.env["GPG_TTY"] = "/dev/ttys999";
    harness = await launchApp(repo);
    await harness.waitForText("src/app.ts");

    await harness.press(" ");
    await harness.waitForText("1 staged");
    await harness.press("c");
    const editor = await harness.waitForText("Commit 1 staged file");
    // The hint is advertised only where git is set up to sign.
    expect(editor).toContain("ctrl+g unlock signer");
    await harness.type("a message worth keeping");
    await harness.press("s", { ctrl: true });
    await harness.waitForText("committing is taking a while");

    await unlockStubAgent(harness, repo);
    // The first ctrl+g only NAMES what it would destroy: nothing in the editor
    // said the unlock ends a write in flight, and ctrl+g is readline's cancel,
    // so it arrives by accident. The confirm modal cannot be used here — it
    // would evict this editor and take the typed message with it.
    await harness.press("g", { ctrl: true });
    const warned = await harness.waitForText("ctrl+g again");
    expect(warned).toContain("committing is still in flight");
    expect(repo.git("log --oneline").trim().split("\n")).toHaveLength(1);

    await harness.press("g", { ctrl: true });
    const unlocked = await harness.waitForText("signer unlocked");
    expect(unlocked).toContain("committing was abandoned");
    // Editor and message intact — nothing was retyped.
    expect(unlocked).toContain("Commit 1 staged file");
    expect(unlocked).toContain("a message worth keeping");

    await harness.press("s", { ctrl: true });
    await harness.waitForText("committed: a message worth keeping");
    expect(repo.git("log --oneline").trim().split("\n")).toHaveLength(2);
    expect(repo.git("cat-file -p HEAD")).toContain("gpgsig");
  }, 30_000);

  test("a REFUSED unlock costs the stalled write nothing", async () => {
    // Ordering, asserted here because only a comment held it before: the plan
    // is built BEFORE anything is killed, so a refusal must leave the stalled
    // write exactly as it was — still stalled, still abortable, not silently
    // destroyed on the way to a "no".
    //
    // The refusal is "no terminal" (GPG_TTY deliberately unset), NOT ssh
    // signing: ssh routes git to ssh-keygen instead of gpg.program, so the stub
    // never runs and there would be no stalled write left to protect.
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    useStubSigner(repo, 300, false);
    process.env["STAGE_STALL_MS"] = "200";
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.press("t");
    await harness.waitForText("Revert commit");
    await harness.press("y");
    await harness.waitForText("x abort it");

    await harness.press("u");
    await harness.waitForText("no terminal to hand over");
    // The write it would have ended is still there, and still offers the abort.
    await harness.waitForText("x abort it");
    expect(repo.git("log --oneline").trim().split("\n")).toHaveLength(1);
  }, 30_000);

  test("unlock refuses while a healthy write is running, instead of killing it", async () => {
    // The guard exists because the handover BLOCKS: sharing the agent with a
    // write that is merely slow would freeze the TUI, and killing it on a
    // keypress would lose work nobody offered up. A write with no stall fact
    // yet is exactly that case — the budget here never elapses.
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    useStubSigner(repo, 300, false);
    repo.write("src/app.ts", "const changed = 1;\n");
    // Long enough that no stall is ever reported: the write is "healthy".
    process.env["STAGE_STALL_MS"] = "60000";
    process.env["GPG_TTY"] = "/dev/ttys999";
    harness = await launchApp(repo);
    await harness.waitForText("src/app.ts");

    await harness.press(" ");
    await harness.waitForText("1 staged");
    await harness.press("c");
    await harness.waitForText("Commit 1 staged file");
    await harness.type("still going");
    await harness.press("s", { ctrl: true });
    // No stall modal and no notice — just a write in progress.
    await harness.waitForGone("is taking a while", 400);

    await harness.press("g", { ctrl: true });
    const refused = await harness.waitForText("unlock once it settles");
    expect(refused).toContain("committing is still running");
    // Refused, not killed: the editor and its message are untouched, and no
    // commit was made either way.
    expect(refused).toContain("still going");
    expect(repo.git("log --oneline").trim().split("\n")).toHaveLength(1);
  }, 30_000);

  test("the modal dismisses ITSELF when the write finishes on its own", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    // Blocks past the budget, then signs: the user unlocking their agent in
    // another terminal, with nothing left to answer here. A revert, not a
    // commit — the commit modal's controller closes the slot on success, so
    // only a runAction write proves the modal reacts to the SETTLE itself.
    useStubSigner(repo, 2, true);
    process.env["STAGE_STALL_MS"] = "200";
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("4"); // commits panel, cursor on HEAD
    await harness.press("t");
    await harness.waitForText("Revert commit");
    await harness.press("y");

    await harness.waitForText("is taking a while");
    await harness.waitForGone("is taking a while", 400);
    await harness.waitForText("reverted");
    expect(repo.git("log -1 --format=%s")).toContain("Revert");
    expect(repo.git("cat-file -p HEAD")).toContain("gpgsig");
  }, 30_000);
});
