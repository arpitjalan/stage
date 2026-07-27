/**
 * TUI flow tests: history editing, custom patch building, find-fixup-base, reflog undo, cherry-pick, the commit graph, and author editing.
 * Split from flows.test.tsx (same harness contract: real keys in, real
 * frames + git out); the shared afterEach boilerplate repeats per file.
 */

import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  createFixtureRepo,
  launchApp,
  seedBasicRepo,
  seedCommit,
  seedMergeConflict,
  seedSshSigning,
  type AppHarness,
} from "./harness";

let harness: AppHarness | null = null;

afterEach(async () => {
  await harness?.dispose();
  harness = null;
  // Tests that pin the no-engine path set this; never leak it forward.
  delete process.env["STAGE_NO_FFF"];
});

describe("custom patch building", () => {
  /** base → target (adds ALPHA+OMEGA) → tip, and the app parked on the log. */
  const seedPatchRepo = () => {
    const repo = createFixtureRepo();
    seedCommit(repo, "a.txt", "one\ntwo\nthree\n", "base");
    seedCommit(repo, "a.txt", "one\nALPHA\ntwo\nthree\nOMEGA\n", "target adds two lines");
    seedCommit(repo, "b.txt", "unrelated\n", "tip");
    return repo;
  };

  test("select one line of an old commit, remove it from that commit", async () => {
    const repo = seedPatchRepo();
    harness = await launchApp(repo);
    await harness.waitForText("target adds two lines");

    await harness.press("4"); // commits panel: tip / target / base
    await harness.press("j"); // the target commit
    await harness.press("p", { ctrl: true });
    await harness.waitForText("Custom patch @"); // the file picker
    await harness.waitForText("a.txt");
    await harness.press("RETURN"); // line editor
    await harness.waitForText("toggle lines");
    await harness.press("j");
    await harness.press("j"); // the +ALPHA row (header, context, +ALPHA)
    await harness.press(" ");
    await harness.press("p", { ctrl: true });
    await harness.waitForText("remove from commit");
    for (let step = 0; step < 3; step += 1) {
      await harness.press("j");
    }
    // Never fire a destructive pick by COUNT alone: prove the cursor sits on
    // the intended item first (menu items may be reordered/gated later).
    await harness.waitForText("▌ remove from commit");
    await harness.press("RETURN");
    await harness.waitForText("removed patch from");

    // The rewritten target lost ALPHA, kept OMEGA; the tip survived.
    expect(repo.git("show HEAD~1:a.txt")).toBe("one\ntwo\nthree\nOMEGA\n");
    expect(repo.git("log --format=%s -1").trim()).toBe("tip");
    expect(repo.git("status --porcelain").trim()).toBe("");
  });

  test("esc keeps the patch (indicator + guard); reset clears it", async () => {
    const repo = seedPatchRepo();
    harness = await launchApp(repo);
    await harness.waitForText("target adds two lines");

    await harness.press("4");
    await harness.press("j");
    await harness.press("p", { ctrl: true });
    // enterPicker is async (listCommitFiles). Wait for the MODE, not just
    // a.txt: the commit's main-pane file list already paints a.txt before
    // pbfiles is active, and space on the commits panel is checkout (Detach
    // HEAD confirm) — the CI flake was that race, not a slow ●.
    await harness.waitForText("Custom patch @");
    await harness.waitForText("toggle file"); // footer = pbfiles context live
    await harness.waitForText("a.txt");
    await harness.press(" "); // whole file into the patch
    // ensureLoaded still does a real git spawn before the glyph flips; keep
    // a generous poll so a starved runner can finish the load.
    await harness.waitForText("●", 300); // the async toggle landed (glyph = whole)
    await harness.press("ESCAPE");
    // Await the EXIT observable (the picker footer leaving) before the next
    // key — and the patch SURVIVED: the commits panel indicator stays.
    await harness.waitForGone("toggle file");
    await harness.waitForText("patch @");

    // History rewrites are guarded off while a patch is active.
    await harness.press("d");
    await harness.waitForText("custom patch active");
    expect(harness.screen()).not.toContain("Drop commit?");

    // ctrl+p on the same commit REOPENS the picker (building continues);
    // ctrl+p inside is the options menu, whose first item resets. The pane
    // TITLE is the observable — the guard notice above owns the footer line
    // for its 3s, so footer hints can't be waited on here.
    await harness.press("p", { ctrl: true });
    await harness.waitForText("Custom patch @");
    await harness.press("p", { ctrl: true });
    await harness.waitForText("reset the custom patch");
    await harness.press("RETURN");
    await harness.waitForText("custom patch reset");
    await harness.waitForGone("patch @");
  }, 60000);
});

describe("history editing", () => {
  test("r rewords HEAD through the prefilled modal", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.press("r");
    await harness.waitForText("Reword");
    await harness.waitForText("initial commit"); // prefill visible in textarea
    await harness.type("v2: ");
    await harness.press("s", { ctrl: true });
    await harness.waitForText("reworded: v2:");
    expect(repo.git("log -1 --format=%s")).toContain("v2: ");
  });

  test("d drops the selected commit after confirmation", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "second.txt", "x\n", "droppable");
    harness = await launchApp(repo);
    await harness.waitForText("droppable");

    await harness.press("4");
    await harness.press("<"); // newest (droppable)
    await harness.press("d");
    await harness.waitForText("Drop commit?");
    await harness.press("y");
    await harness.waitForText("dropped");
    expect(repo.git("log --format=%s")).not.toContain("droppable");
    expect(fs.existsSync(path.join(repo.root, "second.txt"))).toBe(false);
  });

  test("A amends the staged changes into an older commit", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo); // "initial commit" with src/app.ts
    seedCommit(repo, "later.txt", "later\n", "later commit");
    // Stage a change that belongs in the initial commit.
    repo.write("src/app.ts", "const amended = 1;\n");
    repo.git("add src/app.ts");
    harness = await launchApp(repo);
    await harness.waitForText("later commit");

    await harness.press("4");
    await harness.press(">"); // oldest row = initial commit
    await harness.type("A");
    await harness.waitForText("Amend into commit?");
    await harness.press("y");
    await harness.waitForText("amended staged changes into");
    // Same history shape, change inside the OLDER commit's tree, clean index.
    expect(repo.git("log --format=%s").trim().split("\n")).toEqual([
      "later commit",
      "initial commit",
    ]);
    expect(repo.git("show HEAD^:src/app.ts")).toContain("const amended = 1;");
    expect(repo.git("status --porcelain").trim()).toBe("");
  });

  test("A with nothing staged is a notice, not a broken rebase", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.type("A");
    await harness.waitForText("nothing staged");
    expect(harness.screen()).not.toContain("Amend into commit?");
  });

  test("y opens the yank menu; enter picks sha (notice; clipboard is TTY-only)", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    const shortHash = repo.git("rev-parse --short HEAD").trim();
    await harness.press("4");
    await harness.press("y");
    const frame = await harness.waitForText("Yank from");
    expect(frame).toContain("subject");
    expect(frame).toContain("full message");
    // The menu opens on sha (first item); enter picks it.
    await harness.press("RETURN");
    // The notice names the exact short sha of the selected commit.
    await harness.waitForText(`yanked ${shortHash}`);
    await harness.waitForGone("Yank from");
  });

  test("y menu: navigate to subject and pick it", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.press("y");
    await harness.waitForText("Yank from");
    await harness.press("j"); // subject is the second item
    await harness.waitForText("▌ subject");
    await harness.press("RETURN");
    await harness.waitForText("yanked subject");
    await harness.waitForGone("Yank from");
  });

  test("y menu: full message (the async loadCommitDetails path)", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.press("y");
    await harness.waitForText("Yank from");
    for (let step = 0; step < 3; step += 1) {
      await harness.press("j"); // sha → subject → author → full message
    }
    await harness.waitForText("▌ full message");
    await harness.press("RETURN");
    await harness.waitForText("yanked message");
    await harness.waitForGone("Yank from");
  });

  test("y menu: author (the name <email> projection)", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.press("y");
    await harness.waitForText("Yank from");
    await harness.press("j");
    await harness.press("j"); // sha → subject → author
    await harness.waitForText("▌ author");
    await harness.press("RETURN");
    await harness.waitForText("yanked author");
    await harness.waitForGone("Yank from");
  });

  test("y menu: diff on a merge commit refuses instead of copying nothing", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    // A clean merge: git show emits NO combined diff for it, so the pick must
    // notice honestly instead of claiming a yank of an empty clipboard.
    repo.git("checkout -qb side");
    seedCommit(repo, "side.txt", "side\n", "side work");
    repo.git("checkout -q main");
    seedCommit(repo, "main.txt", "main\n", "main work");
    repo.git('merge -q --no-ff side -m "merge side"');
    harness = await launchApp(repo);
    await harness.waitForText("merge side");

    await harness.press("4");
    await harness.press("y");
    await harness.waitForText("Yank from");
    for (let step = 0; step < 4; step += 1) {
      await harness.press("j"); // sha → subject → author → full message → diff
    }
    await harness.waitForText("▌ diff");
    await harness.press("RETURN");
    await harness.waitForText("no diff to copy");
    await harness.waitForGone("Yank from");
  });

  test("y menu: diff copies the commit patch", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.press("y");
    await harness.waitForText("Yank from");
    for (let step = 0; step < 4; step += 1) {
      await harness.press("j"); // sha → subject → author → full message → diff
    }
    await harness.waitForText("▌ diff");
    await harness.press("RETURN");
    await harness.waitForText("yanked diff");
    await harness.waitForGone("Yank from");
  });

  test("y menu: a diff past the OSC-52 budget reports the copy refusal", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    // A patch well past clipboard.ts's 72KB budget → copyToClipboard returns false.
    seedCommit(repo, "big.txt", "x\n".repeat(40_000), "huge file");
    harness = await launchApp(repo);
    await harness.waitForText("huge file");

    await harness.press("4"); // commits panel, parked on the tip (huge file)
    await harness.press("y");
    await harness.waitForText("Yank from");
    for (let step = 0; step < 4; step += 1) {
      await harness.press("j");
    }
    await harness.waitForText("▌ diff");
    await harness.press("RETURN");
    await harness.waitForText("diff too large to copy");
    await harness.waitForGone("Yank from");
  });

  test("y menu: url copies the forge commit URL when origin is a known host", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("remote add origin https://github.com/owner/repo.git");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.press("y");
    await harness.waitForText("Yank from");
    for (let step = 0; step < 5; step += 1) {
      await harness.press("j"); // … → diff → url
    }
    await harness.waitForText("▌ url");
    await harness.press("RETURN");
    await harness.waitForText("yanked url");
    await harness.waitForGone("Yank from");
  });

  test("y menu: url with no remote says there is nothing to copy", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.press("y");
    await harness.waitForText("Yank from");
    for (let step = 0; step < 5; step += 1) {
      await harness.press("j");
    }
    await harness.waitForText("▌ url");
    await harness.press("RETURN");
    await harness.waitForText("no remote — nothing to copy");
    await harness.waitForGone("Yank from");
  });

  test("y menu: url on an unsupported host says so", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("remote add origin https://example.com/owner/repo.git");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.press("y");
    await harness.waitForText("Yank from");
    for (let step = 0; step < 5; step += 1) {
      await harness.press("j");
    }
    await harness.waitForText("▌ url");
    await harness.press("RETURN");
    await harness.waitForText("unsupported git host");
    await harness.waitForGone("Yank from");
  });

  test("y menu: esc closes without copying", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.press("y");
    await harness.waitForText("Yank from");
    await harness.press("ESCAPE");
    await harness.waitForGone("Yank from");
    expect(harness.screen()).not.toContain("yanked");
  });

  test("y on a range stays the instant multi-sha yank (no menu)", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "b.txt", "b\n", "add b");
    harness = await launchApp(repo);
    await harness.waitForText("add b");

    await harness.press("4");
    await harness.press("<");
    await harness.press("v");
    await harness.press("j");
    await harness.waitForText("2 selected");
    await harness.press("y");
    await harness.waitForText("yanked 2 shas");
    expect(harness.screen()).not.toContain("Yank from");
  });

  test("g opens the reset menu with a marked-destructive hard option", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.press("g");
    const frame = await harness.waitForText("Reset main to");
    expect(frame).toContain("keep changes staged");
    expect(frame).toContain("DISCARD all changes");
    await harness.press("ESCAPE");
    await harness.waitForGone("Reset main to");
  });
});

describe("move commit up/down (ctrl+k/ctrl+j, alt arrows)", () => {
  /** a → b → c (c is HEAD), each touching its own file so reorders are clean. */
  const seedThree = (repo: ReturnType<typeof createFixtureRepo>) => {
    seedCommit(repo, "a.txt", "a\n", "commit a");
    seedCommit(repo, "b.txt", "b\n", "commit b");
    seedCommit(repo, "c.txt", "c\n", "commit c");
  };

  test("ctrl+k moves the middle commit up and the cursor follows it", async () => {
    const repo = createFixtureRepo();
    seedThree(repo);
    harness = await launchApp(repo);
    await harness.waitForText("commit c");

    await harness.press("4");
    await harness.press("j"); // middle row (2/3) = commit b
    const short = repo.git("rev-parse --short HEAD~1").trim(); // b's sha, pre-move
    await harness.press("\x0b"); // legacy ctrl+k through the real parser
    await harness.waitForText(`moved ${short} up`);
    // b swapped ahead of c: newest-first is now b, c, a.
    expect(repo.git("log --format=%s").trim().split("\n")).toEqual([
      "commit b",
      "commit c",
      "commit a",
    ]);
    // The cursor tracked the moved commit to row 0 (not a ping-pong onto c).
    expect(harness.screen()).toContain("1/3");
  });

  test("alt+down moves the HEAD commit down (the alt fallback path)", async () => {
    const repo = createFixtureRepo();
    seedThree(repo);
    harness = await launchApp(repo);
    await harness.waitForText("commit c");

    await harness.press("4"); // cursor on commit c (HEAD, row 0)
    const short = repo.git("rev-parse --short HEAD").trim(); // c's sha, pre-move
    await harness.press("\x1b[1;3B"); // alt+down (CSI, exercises the alt spec)
    await harness.waitForText(`moved ${short} down`);
    // c swapped below b: newest-first is now b, c, a.
    expect(repo.git("log --format=%s").trim().split("\n")).toEqual([
      "commit b",
      "commit c",
      "commit a",
    ]);
    // The cursor followed c down to row 1.
    expect(harness.screen()).toContain("2/3");
  });

  test("moving the HEAD commit up refuses; history is untouched", async () => {
    const repo = createFixtureRepo();
    seedThree(repo);
    harness = await launchApp(repo);
    await harness.waitForText("commit c");

    await harness.press("4"); // cursor on HEAD (commit c)
    await harness.press("\x0b"); // ctrl+k
    await harness.waitForText("already the newest commit");
    expect(repo.git("log --format=%s").trim().split("\n")).toEqual([
      "commit c",
      "commit b",
      "commit a",
    ]);
  });

  test("ctrl+k while the /-substring filter narrows the log refuses; history is untouched", async () => {
    const repo = createFixtureRepo();
    // "keep" rows are non-contiguous once filtered — a move would swap the
    // cursor commit with a HIDDEN neighbor and the nudge would misland.
    seedCommit(repo, "a.txt", "a\n", "keep a");
    seedCommit(repo, "b.txt", "b\n", "skip b");
    seedCommit(repo, "c.txt", "c\n", "keep c");
    seedCommit(repo, "d.txt", "d\n", "skip d");
    seedCommit(repo, "e.txt", "e\n", "keep e");
    harness = await launchApp(repo);
    await harness.waitForText("keep e");

    await harness.press("4");
    await harness.press("/");
    await harness.type("keep");
    await harness.press("RETURN");
    await harness.waitForText("keep c"); // visible now: keep e, keep c, keep a
    await harness.press("j"); // cursor on keep c — skip d hides just below it
    await harness.press("\x0b"); // ctrl+k
    await harness.waitForText("not available while log is filtered");
    expect(repo.git("log --format=%s").trim().split("\n")).toEqual([
      "keep e",
      "skip d",
      "keep c",
      "skip b",
      "keep a",
    ]);
  });

  test("ctrl+k with a range selected refuses (move is single-commit); history is untouched", async () => {
    const repo = createFixtureRepo();
    seedThree(repo);
    harness = await launchApp(repo);
    await harness.waitForText("commit c");

    await harness.press("4"); // cursor on HEAD (commit c)
    await harness.press("v"); // start a range at c
    await harness.press("j"); // extend down to commit b — a 2-commit span
    await harness.waitForText("2 selected");
    await harness.press("\x0b"); // ctrl+k — the range guard fires before any rebase
    await harness.waitForText("select a single commit to move");
    expect(repo.git("log --format=%s").trim().split("\n")).toEqual([
      "commit c",
      "commit b",
      "commit a",
    ]);
  });
});

describe("create fixup + squash fixups (F/S)", () => {
  test("F commits the staged changes as a fixup! targeting the selection", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo); // "initial commit" with src/app.ts
    seedCommit(repo, "later.txt", "later\n", "later commit");
    repo.write("src/app.ts", "const fixed = 1;\n");
    repo.git("add src/app.ts");
    harness = await launchApp(repo);
    await harness.waitForText("later commit");

    await harness.press("4");
    await harness.press(">"); // oldest row = initial commit
    await harness.type("F");
    await harness.waitForText("Create fixup commit?");
    await harness.press("y");
    await harness.waitForText("created fixup! for");
    // A REAL commit at HEAD (not melded yet), clean index.
    expect(repo.git("log -1 --format=%s").trim()).toBe("fixup! initial commit");
    expect(repo.git("show HEAD:src/app.ts")).toContain("const fixed = 1;");
    expect(repo.git("status --porcelain").trim()).toBe("");
  });

  test("F with nothing staged is a notice, not a git error", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.type("F");
    await harness.waitForText("nothing staged");
    expect(harness.screen()).not.toContain("Create fixup commit?");
  });

  test("S autosquashes the fixup! commits above the selection", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "later.txt", "later\n", "later commit");
    repo.write("src/app.ts", "const fixed = 2;\n");
    repo.git("add src/app.ts");
    repo.git("commit -qm 'fixup! initial commit'");
    harness = await launchApp(repo);
    await harness.waitForText("fixup! initial commit");

    await harness.press("4");
    await harness.press(">"); // oldest row = initial commit (the fixup's target)
    await harness.type("S");
    await harness.waitForText("Squash fixup commits?");
    await harness.press("y");
    await harness.waitForText("squashed fixups above");
    // The fixup melded into its target; the unrelated tip survived.
    expect(repo.git("log --format=%s").trim().split("\n")).toEqual([
      "later commit",
      "initial commit",
    ]);
    expect(repo.git("show HEAD^:src/app.ts")).toContain("const fixed = 2;");
  });

  test("F and S refuse while an operation is paused (guardHistory)", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedMergeConflict(repo);
    harness = await launchApp(repo);
    await harness.waitForText("MERGING");

    await harness.press("4");
    await harness.type("F");
    await harness.waitForText("finish the current operation first");
    expect(harness.screen()).not.toContain("Create fixup commit?");
    // S routes through the same guard — prove ITS handler is gated too: the
    // confirm must not open (the lingering notice can't vouch for S, but the
    // absent modal can).
    await harness.type("S");
    await harness.press("j"); // any key round-trips the dispatch loop
    expect(harness.screen()).not.toContain("Squash fixup commits?");
  });

  test("S with no fixups above refuses via the planner, history untouched", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "later.txt", "later\n", "plain commit");
    harness = await launchApp(repo);
    await harness.waitForText("plain commit");

    await harness.press("4");
    await harness.press(">");
    await harness.type("S");
    await harness.waitForText("Squash fixup commits?");
    await harness.press("y");
    await harness.waitForText("no fixup! commits above");
    expect(repo.git("log --format=%s").trim().split("\n")).toEqual([
      "plain commit",
      "initial commit",
    ]);
  });
});

describe("find fixup base (ctrl+f)", () => {
  test("jumps the commits panel to the staged changes' owner", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("src/app.ts", "const alpha = 2;\n");
    repo.git("commit -qam 'edit alpha'");
    const target = repo.git("rev-parse --short HEAD").trim();
    seedCommit(repo, "later.txt", "l\n", "later work");
    // Re-edit the line "edit alpha" owns, and stage it.
    repo.write("src/app.ts", "const alpha = 3;\n");
    repo.git("add src/app.ts");
    harness = await launchApp(repo);
    await harness.waitForText("later work");

    await harness.press("2"); // fires from the FILES context binding
    await harness.press("f", { ctrl: true });
    await harness.waitForText(`base ${target}`);
    await harness.waitForText("A amends staged into it");
    // The commits panel is FOCUSED with the base row under the cursor — the
    // position marker only renders on the focused panel. (The footer hint
    // text is hidden behind the notice; the recorded footer-owning hazard.)
    expect(harness.screen()).toContain("[4] Commits");
    expect(harness.screen()).toContain("2/3");
  });

  test("a commits filter that hides the base clears, and the cursor lands ON the base", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("src/app.ts", "const alpha = 2;\n");
    repo.git("commit -qam 'edit alpha'");
    const target = repo.git("rev-parse --short HEAD").trim();
    seedCommit(repo, "later.txt", "l\n", "later work xx");
    seedCommit(repo, "later2.txt", "l\n", "more work xx");
    repo.write("src/app.ts", "const alpha = 3;\n");
    repo.git("add src/app.ts");
    harness = await launchApp(repo);
    await harness.waitForText("more work xx");

    // Narrow commits to rows that EXCLUDE the base, then find it.
    await harness.press("4");
    await harness.press("/");
    await harness.type("xx");
    await harness.press("RETURN");
    await harness.press("f", { ctrl: true });
    await harness.waitForText(`base ${target}`);

    // The cursor sits on the BASE row, not one row off (the restoreSelection
    // remap bug): A's confirm must name the base sha.
    await harness.type("A");
    await harness.waitForText("Amend into commit?");
    await harness.waitForText(`into ${target}`);
    await harness.press("ESCAPE");
  });

  test("ambiguous staged changes refuse with the candidate list", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("src/app.ts", "const alpha = 2;\nconst bravo = 1;\n");
    repo.git("commit -qam 'first edit'");
    repo.write("src/app.ts", "const alpha = 2;\nconst bravo = 2;\n");
    repo.git("commit -qam 'second edit'");
    repo.write("src/app.ts", "const alpha = 9;\nconst bravo = 9;\n");
    repo.git("add src/app.ts");
    harness = await launchApp(repo);
    await harness.waitForText("second edit");

    await harness.press("4"); // the commits-context binding, same id
    await harness.press("f", { ctrl: true });
    await harness.waitForText("span 2 commits");
  });

  test("nothing staged refuses", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("src/app.ts", "unstaged\n");
    harness = await launchApp(repo);
    await harness.waitForText("src/app.ts");

    await harness.press("2");
    await harness.press("f", { ctrl: true });
    await harness.waitForText("nothing staged");
  });
});

describe("reflog undo", () => {
  test("z undoes a commit as a soft reset; the changes come back staged", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "b.txt", "b\n", "add b");
    harness = await launchApp(repo);
    await harness.waitForText("add b");

    await harness.press("z");
    await harness.waitForText("Undo?");
    await harness.waitForText("Soft-reset to");
    await harness.press("y");
    await harness.waitForText("undone");

    expect(repo.git("log --format=%s").trim()).toBe("initial commit");
    // Soft: b.txt is staged again, not lost.
    expect(repo.git("diff --cached --name-only").trim()).toBe("b.txt");
  });

  test("z after a range drop restores the commits via ONE hard reset", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "b.txt", "b\n", "add b");
    seedCommit(repo, "c.txt", "c\n", "add c");
    harness = await launchApp(repo);
    await harness.waitForText("add c");

    // Drop a 2-commit span (the multi-select arc), then undo the whole rebase.
    await harness.press("4");
    await harness.press("<");
    await harness.press("v");
    await harness.press("j");
    await harness.waitForText("2 selected");
    await harness.press("d");
    await harness.waitForText("Drop commits?");
    await harness.press("y");
    await harness.waitForText("dropped 2 commits");
    expect(repo.git("log --format=%s").trim()).toBe("initial commit");

    await harness.press("z");
    await harness.waitForText("Undo?");
    await harness.waitForText("Hard-reset to");
    await harness.press("y");
    await harness.waitForText("undone");
    expect(repo.git("log --format=%s").trim().split("\n")).toEqual([
      "add c",
      "add b",
      "initial commit",
    ]);
    expect(fs.existsSync(path.join(repo.root, "c.txt"))).toBe(true);
  });

  test("z undoes a checkout; Z redoes it", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("checkout -qb feature");
    harness = await launchApp(repo);
    await harness.waitForText("feature");

    await harness.press("z");
    await harness.waitForText("Check out main.");
    await harness.press("y");
    await harness.waitForText("undone");
    expect(repo.git("branch --show-current").trim()).toBe("main");

    await harness.type("Z");
    await harness.waitForText("Check out feature.");
    await harness.press("y");
    await harness.waitForText("redone");
    expect(repo.git("branch --show-current").trim()).toBe("feature");
  });

  test("repeated z unwinds one action at a time", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "b.txt", "b\n", "add b");
    seedCommit(repo, "c.txt", "c\n", "add c");
    harness = await launchApp(repo);
    await harness.waitForText("add c");

    await harness.press("z");
    await harness.waitForText("Undo?");
    await harness.press("y");
    await harness.waitForText("undone");
    await harness.waitForGone("Undo?");

    await harness.press("z");
    await harness.waitForText("Undo?");
    await harness.press("y");
    // Both commits unwound, one per keypress. Gate on "add b" LEAVING the
    // commits panel: "initial commit" is on screen the whole time, so
    // waiting for it returns instantly while the second reset is still
    // in flight (a race only CPU contention makes visible).
    await harness.waitForGone("add b");
    expect(repo.git("log --format=%s").trim()).toBe("initial commit");
  });

  test("a conflicting autostash restore shows the ⚠ done-but tone, stash kept", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    // The commit to be restored rewrites src/app.ts; the dirty edit rewrites
    // it too — the post-undo pop cannot apply cleanly.
    repo.write("src/app.ts", "committed change\n");
    repo.git("commit -qam rewrite-app");
    const before = repo.git("rev-parse HEAD").trim();
    harness = await launchApp(repo);
    await harness.waitForText("rewrite-app");

    // Drop the commit (a rebase — undoable by hard reset), then dirty the
    // same file so the autostash overlaps what the undo restores.
    await harness.press("4");
    await harness.press("<");
    await harness.press("d");
    await harness.waitForText("Drop commit?");
    await harness.press("y");
    await harness.waitForText("dropped");
    repo.write("src/app.ts", "conflicting dirty edit\n");

    await harness.press("z");
    await harness.waitForText("Undo?");
    await harness.press("y");
    await harness.waitForText("⚠ undo done");
    // Both halves are true: the undo landed AND the original edit is safe.
    expect(repo.git("rev-parse HEAD").trim()).toBe(before);
    expect(repo.git("stash list")).toContain("stage undo autostash");
  });

  test("z refuses while an operation is paused", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedMergeConflict(repo);
    harness = await launchApp(repo);
    await harness.waitForText("MERGING");

    await harness.press("z");
    await harness.waitForText("finish the current operation first");
    expect(harness.screen()).not.toContain("Undo?");
  });

  test("Z with nothing undone refuses", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.type("Z");
    await harness.waitForText("nothing to redo");
  });
});

describe("cherry-pick from the branch log", () => {
  // Navigate the branches panel until `branch`'s log previews, then enter it.
  // Each candidate row gets a short waitForText window before moving on —
  // previews build async, so a bare screen poll would overshoot the row.
  const openLog = async (branch: string) => {
    const app = harness!;
    const title = `${branch} — recent commits`;
    await app.press("3");
    await app.press("<");
    // 20 attempts (~600ms) per row: a tighter budget times out under heavy
    // machine load and the catch would then advance PAST the target branch.
    for (let presses = 0; presses < 3; presses += 1) {
      try {
        await app.waitForText(title, 20);
        break;
      } catch {
        await app.press("j");
      }
    }
    await app.waitForText(title);
    await app.press("RETURN");
    await app.waitForText("cherry-pick"); // log footer hint
  };

  test("space in the log view applies the commit onto the current branch", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("checkout -qb picksource");
    seedCommit(repo, "picked.txt", "cherry\n", "pickable commit");
    repo.git("checkout -q main");
    harness = await launchApp(repo);
    await harness.waitForText("picksource");

    // openLog WAITS for each row's async preview before advancing. The old
    // inline nav here used a zero-wait sync screen check: when picksource
    // sorted first (its commit crossed a second boundary, so -committerdate
    // put it above main) AND its preview hadn't painted yet, the check pressed
    // j onto main and then waited forever for picksource's preview — the
    // ~1-in-6 under-load flake.
    await openLog("picksource");
    await harness.press(" ");
    await harness.waitForText("Cherry-pick commit?");
    await harness.press("y");
    await harness.waitForText("cherry-picked");
    expect(repo.git("log -1 --format=%s")).toContain("pickable commit");
    expect(fs.existsSync(path.join(repo.root, "picked.txt"))).toBe(true);
  });

  test("the cursor resets to the top when entering another branch's log", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    // Branch "deep" gets extra commits so its log has rows below the top;
    // branch "top-target" gets one distinct commit that sits at row 0.
    repo.git("checkout -qb deep");
    for (const n of [1, 2]) {
      seedCommit(repo, `deep-${n}.txt`, `${n}\n`, `deep commit ${n}`);
    }
    repo.git("checkout -q main");
    repo.git("checkout -qb top-target");
    seedCommit(repo, "top.txt", "top\n", "top target commit");
    repo.git("checkout -q main");
    harness = await launchApp(repo);
    await harness.waitForText("top-target");

    // Walk the cursor down inside deep's log, leave, then enter the other log:
    // a stale cursor would cherry-pick the wrong row there.
    await openLog("deep");
    await harness.press("j");
    await harness.press("j");
    await harness.press("ESCAPE");
    // A lone ESC is parse-ambiguous: the next key sent too soon merges into an
    // alt+ combo and both drop. Wait for the log footer to clear first.
    await harness.waitForGone("cherry-pick");
    await openLog("top-target");
    await harness.press(" ");
    await harness.waitForText("Cherry-pick commit?");
    await harness.press("y");
    await harness.waitForText("cherry-picked");
    expect(repo.git("log -1 --format=%s")).toContain("top target commit");
  });

  test("the cursor follows its commit when a refresh prepends rows to the same log", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("checkout -qb picksource");
    seedCommit(repo, "one.txt", "1\n", "pickable one");
    seedCommit(repo, "two.txt", "2\n", "pickable two");
    repo.git("checkout -q main");
    harness = await launchApp(repo);
    await harness.waitForText("picksource");

    await openLog("picksource");
    await harness.press("j"); // row 1 = "pickable one" (row 0 is "pickable two")
    // Advance picksource behind the app's back (commit-tree needs no checkout),
    // then refresh: the log gains a row at the top. The cursor must stay on
    // "pickable one" — a raw row index would now target "pickable two".
    const grown = repo
      .git('commit-tree "picksource^{tree}" -p picksource -m "pickable three"')
      .trim();
    repo.git(`update-ref refs/heads/picksource ${grown}`);
    await harness.type("R"); // refresh (uppercase, lazygit parity)
    await harness.waitForText("pickable three");
    await harness.press(" ");
    await harness.waitForText("Cherry-pick commit?");
    await harness.press("y");
    await harness.waitForText("cherry-picked");
    expect(repo.git("log -1 --format=%s")).toContain("pickable one");
  });
});

describe("commit graph", () => {
  /** A merged branch: base → (side work) + (main work) → merge. */
  const seedMergedRepo = (repo: ReturnType<typeof createFixtureRepo>) => {
    seedCommit(repo, "f.txt", "base\n", "base commit");
    repo.git("checkout -q -b side");
    seedCommit(repo, "side.txt", "s\n", "side work");
    repo.git("checkout -q main");
    seedCommit(repo, "main.txt", "m\n", "main work");
    repo.git('merge -q --no-ff -m "merge side" side');
  };

  test("a merge draws the fork glyph and a second lane", async () => {
    const repo = createFixtureRepo();
    seedMergedRepo(repo);
    harness = await launchApp(repo);
    const frame = await harness.waitForText("merge side");

    // The merge row forks (◎─╮); the straddled rows carry the second lane.
    expect(frame).toContain("◎─╮");
    expect(frame).toContain("│");
    expect(frame).toContain("○");
  });

  test("a live filter hides the graph; clearing it brings the lanes back", async () => {
    const repo = createFixtureRepo();
    seedMergedRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("merge side");

    await harness.press("4");
    await harness.press("/");
    await harness.type("side");
    // The narrowed list would draw edges between non-adjacent commits — the
    // graph must vanish entirely, not redraw over the filtered rows.
    await harness.waitForGone("◎");
    expect(harness.screen()).not.toContain("○");

    await harness.press("ESCAPE"); // leave the filter input (query kept)
    await harness.press("ESCAPE"); // clear the filter
    await harness.waitForText("◎─╮");
  });

  test("commitGraph: false renders the plain hash+subject rows", async () => {
    const repo = createFixtureRepo();
    seedMergedRepo(repo);
    harness = await launchApp(repo, { commitGraph: false });
    const frame = await harness.waitForText("merge side");
    expect(frame).not.toContain("◎");
    expect(frame).not.toContain("○");
  });
});

describe("author editing (a on commits)", () => {
  test("set author on an older commit through menu and input", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "two.txt", "2\n", "second commit");
    harness = await launchApp(repo);
    await harness.waitForText("second commit");

    await harness.press("4");
    await harness.press("j"); // the older commit ("initial commit")
    await harness.press("a");
    await harness.waitForText("Amend attribute");
    await harness.press("j"); // set author
    await harness.press("RETURN");
    await harness.waitForText("Set author on");
    await harness.type("Ada Lovelace <ada@example.com>");
    await harness.press("RETURN");
    await harness.waitForText("set author on");
    expect(repo.git('log -1 --format="%an <%ae>" HEAD~1').trim()).toBe(
      "Ada Lovelace <ada@example.com>",
    );
    expect(repo.git("log --format=%s").trim().split("\n")).toEqual([
      "second commit",
      "initial commit",
    ]);
  });

  test("range reset-author rewrites the whole span", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git('commit -q --allow-empty -m second --author="Them <them@example.com>"');
    repo.git('commit -q --allow-empty -m third --author="Them <them@example.com>"');
    harness = await launchApp(repo);
    await harness.waitForText("third");

    await harness.press("4");
    await harness.press("v");
    await harness.press("j"); // span: third + second
    await harness.waitForText("2 selected");
    await harness.press("a");
    await harness.waitForText("Amend attribute — 2 commits");
    await harness.press("RETURN"); // reset author
    await harness.waitForText("reset author on 2 commits");
    expect(repo.git("log -1 --format=%an HEAD").trim()).toBe("Test");
    expect(repo.git("log -1 --format=%an HEAD~1").trim()).toBe("Test");
  });

  test("a non-HEAD merge commit refuses", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("checkout -qb side");
    seedCommit(repo, "s.txt", "s\n", "side work");
    repo.git("checkout -q main");
    seedCommit(repo, "m.txt", "m\n", "main work");
    repo.git('merge -q --no-ff -m "merge side" side');
    seedCommit(repo, "top.txt", "t\n", "on top");
    harness = await launchApp(repo);
    await harness.waitForText("on top");

    await harness.press("4");
    await harness.press("j"); // the merge commit (non-HEAD)
    await harness.waitForText("— merge side"); // its details pane title
    await harness.press("a");
    await harness.waitForText("is a merge — cannot rewrite");
  });
});

describe("revert -m and space checkout (commits panel)", () => {
  /** History with a real merge commit at HEAD. */
  function seedMergedRepo(repo: ReturnType<typeof createFixtureRepo>) {
    seedBasicRepo(repo);
    repo.git("checkout -q -b side");
    repo.write("side.txt", "side\n");
    repo.git("add -A");
    repo.git("commit -qm side-work");
    repo.git("checkout -q main");
    repo.write("main.txt", "main\n");
    repo.git("add -A");
    repo.git("commit -qm main-work");
    repo.git("merge --no-ff --no-edit -q side");
  }

  test("t on a merge row reverts with -m 1 instead of dead-ending", async () => {
    const repo = createFixtureRepo();
    seedMergedRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("Merge branch");

    await harness.press("4"); // commits; cursor on the merge (HEAD)
    await harness.press("t");
    await harness.waitForText("-m 1 revert of merge");
    await harness.press("y");
    await harness.waitForText("reverted");
    expect(repo.git("log --format=%s -1")).toContain("Revert");
    // The merge brought side.txt in; the revert takes it back out.
    expect(fs.existsSync(path.join(repo.root, "side.txt"))).toBe(false);
  });

  test("a range containing a merge refuses to revert", async () => {
    const repo = createFixtureRepo();
    seedMergedRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("Merge branch");

    await harness.press("4");
    await harness.press("v"); // anchor on the merge row
    await harness.press("j"); // extend over main-work
    await harness.press("t");
    await harness.waitForText("range contains a merge — revert it alone");
    expect(repo.git("log --format=%s -1")).toContain("Merge"); // untouched
  });

  test("space checks the commit out detached", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "s.txt", "one\n", "extra commit");
    harness = await launchApp(repo);
    await harness.waitForText("extra commit");

    await harness.press("4");
    await harness.press("j"); // extra commit → the seed commit below it
    await harness.press(" ");
    await harness.waitForText("Checkout commit?");
    await harness.press("y");
    await harness.waitForText("detached at");
    await harness.waitForText("(detached)");
    expect(repo.git("status -sb")).toContain("## HEAD (no branch)");
    expect(repo.git("log --format=%s -1")).not.toContain("extra commit");
  });
});

describe("select branch commits (*)", () => {
  test("* range-selects the commits on top of the base branch; a range verb sees both", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo); // "initial commit" on main
    repo.git("checkout -qb feature");
    seedCommit(repo, "one.txt", "1\n", "feature one");
    seedCommit(repo, "two.txt", "2\n", "feature two"); // HEAD → commits row 0
    harness = await launchApp(repo);
    await harness.waitForText("feature two");

    await harness.press("4"); // commits panel
    await harness.type("*");
    // The two feature commits (above main) become the range — the header count
    // reflects it, and the base commit is left out.
    await harness.waitForText("2 selected");

    // A range verb consumes the whole span: C copies both commits.
    await harness.type("C");
    await harness.waitForText("2 copied");
  });

  test("* on the base branch itself selects nothing and says so", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "b.txt", "b\n", "second on main");
    harness = await launchApp(repo);
    await harness.waitForText("second on main");

    await harness.press("4");
    await harness.type("*");
    await harness.waitForText("no commits on top of main");
    expect(harness.screen()).not.toContain("selected");
  });
});

describe("commit signature display", () => {
  test("a signed commit names its signer; the unsigned one below carries no row", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo); // "initial commit", unsigned
    seedSshSigning(repo);
    seedCommit(repo, "signed.txt", "s\n", "signed commit");
    harness = await launchApp(repo);
    await harness.waitForText("signed commit");

    await harness.press("4"); // commits panel: signed commit / initial commit
    await harness.waitForText("Author:"); // the commit view's meta box
    await harness.waitForText("Signed: good — probe@stage");
    // Position, not just presence: the row belongs directly under Date:, and
    // its label lines up with its neighbours (all three pad to 8 columns).
    // Without the adjacency check a JSX reorder that drops the row below the
    // body keeps every geometry assertion green — the meta box is as tall
    // either way.
    const rows = harness.screen().split("\n");
    const dateIndex = rows.findIndex((row) => row.includes("Date:"));
    const signedIndex = rows.findIndex((row) => row.includes("Signed:"));
    expect(signedIndex).toBe(dateIndex + 1);
    expect(rows[signedIndex]!.indexOf("Signed:")).toBe(rows[dateIndex]!.indexOf("Date:"));

    await harness.press("j"); // the unsigned parent
    await harness.waitForText("— initial commit"); // its view's pane title
    expect(harness.screen()).toContain("Author:");
    expect(harness.screen()).not.toContain("Signed:");
  });
});
