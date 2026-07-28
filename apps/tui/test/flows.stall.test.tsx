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
 *  SIG_CREATED. `exec` for the endless variant so the recorded pid IS the
 *  sleeping process and cleanup cannot miss it. */
function useStubSigner(
  repo: ReturnType<typeof createFixtureRepo>,
  seconds: number,
  answer: boolean,
) {
  const script = path.join(repo.root, "signer.sh");
  fs.writeFileSync(
    script,
    [
      "#!/bin/sh",
      `echo $$ > ${JSON.stringify(path.join(repo.root, "signer.pid"))}`,
      `${answer ? "" : "exec "}sleep ${seconds}`,
      ...(answer
        ? [
            'echo "[GNUPG:] SIG_CREATED B" >&2',
            "echo '-----BEGIN PGP SIGNATURE-----'",
            "echo",
            "echo 'aGVsbG8K'",
            "echo '-----END PGP SIGNATURE-----'",
          ]
        : []),
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  repo.git(`config gpg.program ${JSON.stringify(script)}`);
  repo.git("config commit.gpgsign true");
  repo.git("config user.signingkey ABCD1234");
  // The stub is untracked noise in the worktree; ignore it so it cannot show up
  // in the files panel and shift the selection under the test.
  fs.appendFileSync(path.join(repo.root, ".git", "info", "exclude"), "signer.sh\nsigner.pid\n");
}

afterEach(async () => {
  const pidFile = harness ? path.join(harness.repo.root, "signer.pid") : null;
  await harness?.dispose();
  harness = null;
  delete process.env["STAGE_STALL_MS"];
  // Never leave a blocked signer behind.
  if (pidFile && fs.existsSync(pidFile)) {
    const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
    if (Number.isInteger(pid) && pid > 0) {
      try {
        // The stub is IN git's group, not its own: -pid names nothing, so the
        // direct kill is the one that lands when a test ended before aborting.
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone with its group.
      }
    }
  }
});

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
