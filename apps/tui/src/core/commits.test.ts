import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadCommitDetails, loadCommits, objectExists, parseSignatureStatus } from "./commits";
import { GitError, gitSpawnCount } from "./gitRunner";
import { clearSignerAvailability } from "./signer";
import type { SignatureStatus } from "./types";

let root: string;
const git = (args: string) => execSync(`git ${args}`, { cwd: root, encoding: "utf8" });

function commitWithMessage(message: string, sign = false) {
  fs.appendFileSync(path.join(root, "f.txt"), "x\n");
  git("add -A");
  // -F keeps control bytes intact (git only forbids NUL).
  const messagePath = path.join(root, ".msg");
  fs.writeFileSync(messagePath, message);
  git(`${sign ? "-c commit.gpgsign=true " : ""}commit -q -F ${JSON.stringify(messagePath)}`);
  fs.rmSync(messagePath);
}

/**
 * ssh signing, not gpg: ssh-keygen is stock everywhere this suite runs and
 * needs no agent/keyring. The key lives outside the worktree so `add -A`
 * cannot commit it.
 */
let signingDir: string | null = null;
function enableSshSigning() {
  signingDir = fs.mkdtempSync(path.join(os.tmpdir(), "stage-signing-"));
  const key = path.join(signingDir, "key");
  execSync(`ssh-keygen -t ed25519 -N "" -f ${JSON.stringify(key)} -C probe@stage`, {
    stdio: "ignore",
  });
  const allowedSigners = path.join(signingDir, "allowed_signers");
  fs.writeFileSync(allowedSigners, `probe@stage ${fs.readFileSync(`${key}.pub`, "utf8").trim()}\n`);
  git("config gpg.format ssh");
  git(`config user.signingkey ${JSON.stringify(`${key}.pub`)}`);
  git(`config gpg.ssh.allowedSignersFile ${JSON.stringify(allowedSigners)}`);
}

/**
 * Rewrite HEAD as a commit carrying a PGP signature header, so git invokes
 * gpg.program to verify it. The signature is nonsense on purpose — this exists
 * to reach the gpg code path, not to produce a valid signature, and no gnupg
 * is installed anywhere this suite runs.
 */
function graftPgpSignature() {
  const object = git("cat-file -p HEAD");
  const lines: string[] = [];
  for (const line of object.split("\n")) {
    lines.push(line);
    if (line.startsWith("committer ")) {
      lines.push(
        "gpgsig -----BEGIN PGP SIGNATURE-----",
        " ",
        " iQIzBAABCgAdFiEEnotarealsignature==",
        " -----END PGP SIGNATURE-----",
      );
    }
  }
  const objectPath = path.join(root, ".grafted");
  fs.writeFileSync(objectPath, lines.join("\n"));
  const sha = git(`hash-object -t commit -w ${JSON.stringify(objectPath)}`).trim();
  fs.rmSync(objectPath);
  git(`reset -q --soft ${sha}`);
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "stage-commits-test-"));
  git("init -q -b main");
  git("config user.email t@t");
  git("config user.name t");
  // Without this a developer's global commit.gpgsign=true would sign these
  // commits, so "unsigned reads N" would assert the machine, not the code.
  git("config commit.gpgsign false");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  if (signingDir) {
    fs.rmSync(signingDir, { recursive: true, force: true });
    signingDir = null;
  }
  delete process.env["STAGE_SIGNATURE_TIMEOUT_MS"];
  // Availability is resolved once per root and these roots are throwaway, but
  // a stale entry would silently decide the next test's signature verdicts.
  clearSignerAvailability();
});

describe("log parsing is immune to control bytes in messages", () => {
  test("a subject containing 0x1e/0x1f cannot fracture the commit list", async () => {
    commitWithMessage("plain first commit");
    commitWithMessage("evil \x1e subject \x1f with separators");

    const commits = await loadCommits(root);
    expect(commits).toHaveLength(2);
    expect(commits[0]!.subject).toContain("evil");
    expect(commits[0]!.subject).toContain("with separators");
    // Every hash must be a real 40-char object id (no phantom rows).
    for (const commit of commits) {
      expect(commit.hash).toMatch(/^[0-9a-f]{40}$/);
    }
  });

  test("a body containing 0x1f is not truncated", async () => {
    commitWithMessage("subject line\n\nbody before \x1f body after");
    const details = await loadCommitDetails(root, "HEAD");
    expect(details.body).toContain("body before");
    expect(details.body).toContain("body after");
  });
});

describe("signature fields (%G? / %GS)", () => {
  test("a signed commit with an allowed signer reads G plus the signer", async () => {
    enableSshSigning();
    commitWithMessage("signed commit", true);

    const details = await loadCommitDetails(root, "HEAD");
    expect(details.signature).toBe("G");
    expect(details.signer).toBe("probe@stage");
  });

  test("an unsigned commit reads N with no signer", async () => {
    commitWithMessage("plain commit");

    const details = await loadCommitDetails(root, "HEAD");
    expect(details.signature).toBe("N");
    expect(details.signer).toBe("");
  });

  test("a signature from an unlisted key reads U with an EMPTY signer", async () => {
    enableSshSigning();
    commitWithMessage("signed commit", true);
    // git verifies the signature but cannot name the key: %GS is empty here,
    // which is why the display mapping must not render a dangling "— ".
    git("config gpg.ssh.allowedSignersFile /dev/null");

    const details = await loadCommitDetails(root, "HEAD");
    expect(details.signature).toBe("U");
    expect(details.signer).toBe("");
  });

  test("a status this git version doesn't define reads as cannot-verify, not unsigned", () => {
    // "N" asserts "no signature"; saying that about a commit whose status we
    // don't understand would be a lie.
    expect(parseSignatureStatus("Q")).toBe("E");
    expect(parseSignatureStatus("GG")).toBe("E");
    const known: SignatureStatus[] = ["G", "B", "U", "X", "Y", "R", "E", "N"];
    for (const status of known) {
      expect(parseSignatureStatus(status)).toBe(status);
    }
    // An absent field claims nothing at all.
    expect(parseSignatureStatus(undefined)).toBe("N");
  });

  test("an unverifiable signing config still renders the commit, as cannot-verify", async () => {
    enableSshSigning();
    commitWithMessage("signed subject\n\nsigned body", true);
    // Uppercase is invalid (git wants lowercase) — the typo a developer with
    // global signing config makes. git validates gpg.format only when asked to
    // CHECK a signature, so %G? alone turns this `show -s` into exit 128.
    git("config gpg.format SSH");

    const details = await loadCommitDetails(root, "HEAD");
    expect(details.signature).toBe("E");
    expect(details.signer).toBe("");
    // The point of the fallback: message and metadata survive a config typo.
    expect(details.body).toBe("signed subject\n\nsigned body");
    expect(details.author).toBe("t");
  });

  test("the commits LIST never asks git to verify a signature", async () => {
    // Verification costs a subprocess PER COMMIT: measured 0.02s → 3.0s for 300
    // signed commits, and loadCommits also backs branch previews. There is no
    // way to assert "%G? is absent" from the outside, so this leans on the same
    // git behavior the fallback above exists for — an invalid gpg.format makes
    // a signature-checking format exit 128, so a %G? that crept into
    // loadCommits' format would throw here instead of listing the commit.
    enableSshSigning();
    commitWithMessage("signed commit", true);
    git("config gpg.format SSH");

    const commits = await loadCommits(root);
    expect(commits).toHaveLength(1);
    expect(commits[0]!.subject).toBe("signed commit");
  });

  test("a verification that blocks is cut loose, and the commit still renders", async () => {
    // gpg can block for seconds (cold agent, hardware token, keyserver lookup)
    // and the diff racing this read needs no signature data. Stand in for it
    // with a gpg.program that never answers — no gnupg required.
    const blocker = path.join(root, "hang.sh");
    fs.writeFileSync(blocker, "#!/bin/sh\nsleep 30\n");
    fs.chmodSync(blocker, 0o755);
    commitWithMessage("signed subject\n\nsigned body");
    graftPgpSignature();
    git(`config gpg.program ${JSON.stringify(blocker)}`);

    process.env["STAGE_SIGNATURE_TIMEOUT_MS"] = "150";
    const started = performance.now();
    const details = await loadCommitDetails(root, "HEAD");
    const elapsed = performance.now() - started;

    expect(details.signature).toBe("E");
    // Bounded by the budget, not by the blocker's 30s.
    expect(elapsed).toBeLessThan(10_000);
    // The whole point: the commit renders anyway.
    expect(details.body).toBe("signed subject\n\nsigned body");
    expect(details.author).toBe("t");
  });

  test("a verdict is reused per object, so a rebuild runs no second verification", async () => {
    // Reflog views take the refresh-scoped cache key, so this read repeats on
    // every watcher tick for a fact that cannot change per sha.
    enableSshSigning();
    commitWithMessage("signed commit", true);
    const sha = git("rev-parse HEAD").trim();

    const first = await loadCommitDetails(root, sha);
    expect(first.signature).toBe("G");
    // Break verification AFTER the verdict is known. A re-verifying read would
    // now fall back to "E"; the remembered verdict must survive, and the rest
    // of the record must still come from git.
    git("config gpg.format SSH");
    const second = await loadCommitDetails(root, sha);
    expect(second.signature).toBe("G");
    expect(second.signer).toBe("probe@stage");
    expect(second.body).toBe("signed commit");
  });

  test("a FALLBACK verdict is never remembered", async () => {
    // "cannot verify" means we could not ask — freezing it onto the object
    // would outlive the broken config that caused it.
    enableSshSigning();
    commitWithMessage("signed commit", true);
    const sha = git("rev-parse HEAD").trim();

    git("config gpg.format SSH");
    expect((await loadCommitDetails(root, sha)).signature).toBe("E");
    git("config gpg.format ssh");
    expect((await loadCommitDetails(root, sha)).signature).toBe("G");
  });

  test("a ref is never used as a verdict key", async () => {
    // "HEAD" names a different commit after every write; caching on it would
    // report the old commit's verdict for the new one.
    enableSshSigning();
    commitWithMessage("signed commit", true);
    expect((await loadCommitDetails(root, "HEAD")).signature).toBe("G");

    git("config commit.gpgsign false");
    commitWithMessage("unsigned tip");
    expect((await loadCommitDetails(root, "HEAD")).signature).toBe("N");
  });

  test("a SIGNED commit's control-byte body still parses whole", async () => {
    // The field ordering is the point: %GS is free-form too, so placing it
    // after %B would let this body swallow the signer (or the signer's own
    // text fracture the body).
    enableSshSigning();
    commitWithMessage("signed subject\n\nbody before \x1f\x1e body after", true);

    const details = await loadCommitDetails(root, "HEAD");
    expect(details.signature).toBe("G");
    expect(details.signer).toBe("probe@stage");
    expect(details.body).toContain("body before");
    expect(details.body).toContain("body after");
    expect(details.body.startsWith("signed subject")).toBe(true);
  });

  test("a signed commit on a box that cannot RUN the signer reads E, not N", async () => {
    // git reports a missing gpg on stderr — which we may not parse — and still
    // exits 0 with %G? = N, indistinguishable from an unsigned commit. Saying
    // "not signed" about a commit that carries a signature is the lie this
    // closes; the signer's absence is what makes N unbelievable.
    commitWithMessage("signed subject\n\nsigned body");
    graftPgpSignature();
    git(`config gpg.program ${JSON.stringify(path.join(root, "no-such-gpg"))}`);

    const details = await loadCommitDetails(root, "HEAD");
    expect(details.signature).toBe("E");
    expect(details.signer).toBe("");
    expect(details.body).toBe("signed subject\n\nsigned body");
  });

  test("an unsigned commit reads N, and a resolvable signer costs it no extra read", async () => {
    // /bin/sh stands in for an installed gpg: it is never RUN (git invokes the
    // signer only when there is a signature to check), it just has to exist.
    git("config gpg.program /bin/sh");
    commitWithMessage("first");
    // Warms the session-long availability fact, so the count below measures the
    // per-commit cost, not the one-time config read.
    expect((await loadCommitDetails(root, "HEAD")).signature).toBe("N");

    commitWithMessage("second");
    const before = gitSpawnCount();
    const details = await loadCommitDetails(root, "HEAD");
    expect(details.signature).toBe("N");
    expect(details.signer).toBe("");
    // Exactly the one `show` — no object read behind it.
    expect(gitSpawnCount() - before).toBe(1);
  });

  test("with NO signer, the browsable commits cost one indexing pass, not a read each", async () => {
    // The honest answer needs the OBJECT, but not one spawn per commit: a
    // single --pretty=raw pass indexes every commit the panel can reach, and
    // only a commit outside it pays for itself.
    git(`config gpg.program ${JSON.stringify(path.join(root, "no-such-gpg"))}`);
    commitWithMessage("one");
    commitWithMessage("two");
    commitWithMessage("three");
    const shas = git("log --format=%H").trim().split("\n");

    // First view pays the pass; every later one is answered from it.
    expect((await loadCommitDetails(root, shas[0]!)).signature).toBe("N");
    const before = gitSpawnCount();
    for (const sha of shas.slice(1)) {
      expect((await loadCommitDetails(root, sha)).signature).toBe("N");
    }
    // One `show` per commit and NOTHING else — no cat-file behind any of them.
    expect(gitSpawnCount() - before).toBe(shas.length - 1);
  });

  test("a commit the indexing pass never saw is still read individually", async () => {
    // The index is not a sampled gate: absence means "not looked at", so a
    // commit outside it must not be reported as unsigned by omission.
    git(`config gpg.program ${JSON.stringify(path.join(root, "no-such-gpg"))}`);
    commitWithMessage("scanned");
    expect((await loadCommitDetails(root, "HEAD")).signature).toBe("N");

    // Committed AFTER the pass ran, so the index cannot know about it — and it
    // is signed, which the pass would otherwise have to guess wrong.
    commitWithMessage("later signed subject");
    graftPgpSignature();
    const sha = git("rev-parse HEAD").trim();
    expect((await loadCommitDetails(root, sha)).signature).toBe("E");
  });
});

describe("objectExists", () => {
  test("tells a present object from a missing one by exit code", async () => {
    // The reflog pane leans on this to decide whether "object no longer exists"
    // is the truth or a lie about a read that failed for some other reason.
    commitWithMessage("present");
    const sha = git("rev-parse HEAD").trim();

    expect(await objectExists(root, sha)).toBe(true);
    expect(await objectExists(root, "0".repeat(40))).toBe(false);
  });
});

describe("graph fields (parents + author)", () => {
  test("parents come back in %P order and the merge row carries both", async () => {
    commitWithMessage("base");
    const baseHash = git("rev-parse HEAD").trim();
    git("checkout -q -b side");
    commitWithMessage("side work");
    const sideHash = git("rev-parse HEAD").trim();
    git("checkout -q main");
    commitWithMessage("main work");
    const mainHash = git("rev-parse HEAD").trim();
    git("merge -q --no-ff -m merged side");

    const commits = await loadCommits(root);
    const merge = commits.find((commit) => commit.subject === "merged")!;
    // First parent = the branch merged INTO (main), second = the merged one.
    expect(merge.parents).toEqual([mainHash, sideHash]);
    const base = commits.find((commit) => commit.hash === baseHash)!;
    expect(base.parents).toEqual([]);
    for (const commit of commits) {
      expect(commit.author).toBe("t");
    }
  });

  test("an octopus merge carries all parents in %P order", async () => {
    const commitFile = (file: string, message: string) => {
      fs.appendFileSync(path.join(root, file), "x\n");
      git("add -A");
      git(`commit -q -m ${JSON.stringify(message)}`);
    };
    commitWithMessage("base");
    for (const branch of ["b1", "b2"]) {
      git(`checkout -q -b ${branch} main`);
      commitFile(`${branch}.txt`, `${branch} work`);
    }
    git("checkout -q main");
    // main needs its own commit or the octopus fast-forwards past it and
    // records only two parents.
    commitFile("main.txt", "main work");
    git("merge -q -m octopus b1 b2");

    const merge = (await loadCommits(root)).find((commit) => commit.subject === "octopus")!;
    expect(merge.parents).toHaveLength(3);
    expect(merge.parents.every((parent) => /^[0-9a-f]{40}$/.test(parent))).toBe(true);
  });

  test("topo-order groups a branch's commits even when dates interleave", async () => {
    // Same-second commits are the recorded branch-tie hazard; topo-order must
    // keep each side contiguous regardless of timestamps.
    const commitFile = (file: string, message: string) => {
      fs.appendFileSync(path.join(root, file), "x\n");
      git("add -A");
      git(`commit -q -m ${JSON.stringify(message)}`);
    };
    commitWithMessage("base");
    git("checkout -q -b side");
    commitFile("side.txt", "side 1");
    commitFile("side.txt", "side 2");
    git("checkout -q main");
    commitFile("main.txt", "main 1");
    git("merge -q --no-ff -m merged side");

    const subjects = (await loadCommits(root)).map((commit) => commit.subject);
    const side1 = subjects.indexOf("side 1");
    const side2 = subjects.indexOf("side 2");
    expect(Math.abs(side2 - side1)).toBe(1);
  });
});

describe("log cache", () => {
  test("new commits invalidate the cached list", async () => {
    commitWithMessage("first");
    const before = await loadCommits(root);
    expect(before).toHaveLength(1);

    commitWithMessage("second");
    const after = await loadCommits(root);
    expect(after).toHaveLength(2);
    expect(after[0]!.subject).toBe("second");
  });
});

describe("path filter", () => {
  // Commit a named file with given content — the path filter's unit of work.
  const commitFile = (file: string, subject: string) => {
    fs.writeFileSync(path.join(root, file), `${subject}\n`);
    git("add -A");
    git(`commit -q -m ${JSON.stringify(subject)}`);
  };

  test("a file pathspec returns only the commits touching that file", async () => {
    commitFile("a.txt", "a1");
    commitFile("b.txt", "b1");
    commitFile("a.txt", "a2");
    commitFile("b.txt", "b2");

    const aOnly = await loadCommits(root, undefined, 300, undefined, {
      pathspec: "a.txt",
      follow: false,
    });
    expect(aOnly.map((commit) => commit.subject)).toEqual(["a2", "a1"]);

    const bOnly = await loadCommits(root, undefined, 300, undefined, {
      pathspec: "b.txt",
      follow: false,
    });
    expect(bOnly.map((commit) => commit.subject)).toEqual(["b2", "b1"]);
  });

  test("follow=true crosses a rename; follow=false stops at it", async () => {
    commitFile("a.txt", "a1");
    commitFile("a.txt", "a2");
    git("mv a.txt c.txt");
    git(`commit -q -m ${JSON.stringify("rename a to c")}`);
    commitFile("c.txt", "c1");

    const followed = await loadCommits(root, undefined, 300, undefined, {
      pathspec: "c.txt",
      follow: true,
    });
    // Crosses the rename back into a.txt's history.
    expect(followed.map((commit) => commit.subject)).toEqual(["c1", "rename a to c", "a2", "a1"]);

    const unfollowed = await loadCommits(root, undefined, 300, undefined, {
      pathspec: "c.txt",
      follow: false,
    });
    // Stops at the rename — nothing before c.txt existed under that path.
    expect(unfollowed.map((commit) => commit.subject)).toEqual(["c1", "rename a to c"]);
  });

  test("a directory pathspec matches every commit under it (follow=false)", async () => {
    fs.mkdirSync(path.join(root, "dir"));
    commitFile("dir/x.txt", "x1");
    commitFile("top.txt", "top1");
    commitFile("dir/y.txt", "y1");

    const under = await loadCommits(root, undefined, 300, undefined, {
      pathspec: "dir/",
      follow: false,
    });
    expect(under.map((commit) => commit.subject)).toEqual(["y1", "x1"]);
  });
});

describe("exit 128 is a question, not an answer", () => {
  test("an unborn HEAD reads as an empty history", async () => {
    // `git init` and nothing else: git log exits 128 here, and this is the ONE
    // case where empty is the truthful answer.
    expect(await loadCommits(root)).toEqual([]);
  });

  test("a fatal that is NOT an unborn HEAD throws instead of reading as empty", async () => {
    commitWithMessage("first commit");
    // A ref that resolves to nothing: git log exits 128 exactly as it does on a
    // fresh repo, but HEAD is perfectly readable. Taking the exit code alone
    // rendered this as "no commits yet" — an empty panel next to a branches
    // panel naming the very commit above, and no error anywhere.
    const failure = await loadCommits(root, "refs/heads/does-not-exist").then(
      () => null,
      (error: unknown) => error,
    );
    // The 128 path specifically — asserting "it threw" would also pass if the
    // guard rethrew something else entirely.
    expect(failure).toBeInstanceOf(GitError);
    expect((failure as GitError).exitCode).toBe(128);
    // …and the same repo still reads its real history, so the guard costs
    // nothing on the happy path.
    expect(await loadCommits(root)).toHaveLength(1);
  });
});
