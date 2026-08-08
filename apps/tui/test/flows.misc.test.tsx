/**
 * TUI flow tests: the command log, the lazygit-parity paper-cut batch, and range select.
 * Split from flows.test.tsx (same harness contract: real keys in, real
 * frames + git out); the shared afterEach boilerplate repeats per file.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { setIgnoreWhitespace, setRenameThreshold } from "../src/core/diffs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createFixtureRepo,
  launchApp,
  seedBasicRepo,
  seedCommit,
  seedMergeConflict,
  type AppHarness,
} from "./harness";

let harness: AppHarness | null = null;

afterEach(async () => {
  await harness?.dispose();
  harness = null;
  // Tests that pin the no-engine path set this; never leak it forward.
  delete process.env["STAGE_NO_FFF"];
  // The rename-threshold nudge writes core/diffs module state; reset it so a
  // raised value can't bleed into a later test's diff loads.
  setRenameThreshold(null);
});

describe("command log", () => {
  test("@ shows the strip; mutations stream their commands, reads never appear", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("src/app.ts", "const changed = 1;\n");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    // Hidden by default: no strip chrome anywhere.
    expect(harness.screen()).not.toContain("Command log");

    await harness.type("@");
    await harness.waitForText("show command log");
    await harness.press("RETURN");
    await harness.waitForText("commands stage runs appear here");

    // A real mutation streams its action line + the exact git command.
    await harness.press("2");
    await harness.press(" ");
    await harness.waitForText("git add -- src/app.ts");
    // The log line lands when the spawn STARTS — gate the index assertion
    // on the done notice so a loaded machine can't race the add itself.
    await harness.waitForText("staged src/app.ts");
    expect(repo.git("diff --cached --name-only")).toContain("src/app.ts");

    // The refresh that followed ran plenty of reads (status, for-each-ref,
    // log) — none of them may reach the log.
    expect(harness.screen()).not.toContain("for-each-ref");
    expect(harness.screen()).not.toContain("porcelain");
  });

  test("focus isolates the keys; esc returns; hide removes the strip", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    // TWO dirty files so the files panel has rows: the isolation assertion
    // below is only load-bearing if a leaked j would visibly move a selection.
    repo.write("src/app.ts", "const changed = 1;\n");
    repo.write("README.md", "# changed\n");
    // commandLog: true — the config default puts the strip up at startup.
    harness = await launchApp(repo, { commandLog: true });
    await harness.waitForText("commands stage runs appear here");
    await harness.waitForText("1/2"); // files panel populated, row 1 selected

    await harness.type("@");
    await harness.waitForText("focus command log");
    await harness.press("j");
    await harness.press("RETURN");
    // The isolated cmdlog context owns the footer now.
    await harness.waitForText("top/bottom");
    // j must scroll the log, not move the files-panel selection.
    await harness.press("j");
    expect(harness.screen()).toContain("1/2");

    await harness.press("ESCAPE");
    // Back to the panel chain: the footer regained the files-panel hints.
    await harness.waitForText("stage/unstage");

    await harness.type("@");
    await harness.waitForText("hide command log");
    await harness.press("RETURN");
    await harness.waitForGone("commands stage runs appear here");
  });
});

describe("paper-cut batch (lazygit parity)", () => {
  // The ctrl+w toggle flips MODULE state in core/diffs: a test failing
  // between its two presses must not leak "hide whitespace" into later tests.
  afterEach(() => {
    setIgnoreWhitespace(false);
  });

  test("w commits through a failing pre-commit hook; plain c cannot", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    // Pin hooksPath so an ambient global core.hooksPath can't bypass the hook.
    repo.git("config core.hooksPath .git/hooks");
    const hookDir = path.join(repo.root, ".git", "hooks");
    fs.mkdirSync(hookDir, { recursive: true });
    fs.writeFileSync(path.join(hookDir, "pre-commit"), "#!/bin/sh\nexit 1\n");
    fs.chmodSync(path.join(hookDir, "pre-commit"), 0o755);
    repo.write("src/app.ts", "const changed = 1;\n");
    repo.git("add -A");
    harness = await launchApp(repo);
    await harness.waitForText("1 staged");

    // The hook blocks a plain commit (the modal stays open on failure).
    await harness.press("2");
    await harness.press("c");
    await harness.waitForText("Commit 1 staged file");
    await harness.type("blocked");
    await harness.press("s", { ctrl: true });
    await harness.waitForText("✗");
    await harness.press("ESCAPE");
    // Await esc's observable before the next key (the alt-chord merge hazard).
    await harness.waitForGone("Commit 1 staged file");

    // w: prefilled WIP, --no-verify, and the title says hooks are skipped.
    await harness.press("w");
    await harness.waitForText("hooks skipped");
    expect(harness.screen()).toContain("WIP");
    await harness.press("s", { ctrl: true });
    await harness.waitForText("committed: WIP");
    expect(repo.git("log --format=%s -1").trim()).toBe("WIP");
  });

  test("i on a tracked file confirms, then unindexes and ignores it", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("README.md", "# changed\n"); // a tracked file with a visible row
    harness = await launchApp(repo);
    await harness.waitForText("README.md");

    await harness.press("2");
    await harness.press("i");
    await harness.waitForText("add to .gitignore");
    await harness.press("RETURN"); // .gitignore (item 1)
    await harness.waitForText("Ignore tracked file?");
    await harness.press("y");
    await harness.waitForText("ignored README.md");

    expect(repo.git("ls-files README.md").trim()).toBe("");
    expect(fs.readFileSync(path.join(repo.root, ".gitignore"), "utf8")).toContain("/README.md");
    expect(fs.existsSync(path.join(repo.root, "README.md"))).toBe(true);
  });

  test("- checks out the previous branch from the branches panel", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("checkout -qb feature");
    harness = await launchApp(repo);
    await harness.waitForText("feature");

    await harness.press("3");
    await harness.press("-");
    await harness.waitForText("checked out main");
    expect(repo.git("branch --show-current").trim()).toBe("main");
  });

  test(": runs an ad-hoc shell command in the repo root", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.type(":");
    await harness.waitForText("Shell command");
    await harness.type("touch from-shell.txt");
    await harness.press("RETURN");
    await harness.waitForText("command finished");
    expect(fs.existsSync(path.join(repo.root, "from-shell.txt"))).toBe(true);
  });

  test("} and { nudge the diff context for the session, clamping at 0", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.type("}");
    await harness.waitForText("diff context: 4 lines");
    // Down through the floor: 4 → 0 in four presses, then one more { must
    // not go negative (the clamp swallows it — still 0 on a later }).
    for (const expected of ["3", "2", "1", "0"]) {
      await harness.type("{");
      await harness.waitForText(`diff context: ${expected} line`);
    }
    await harness.type("{");
    await harness.type("}");
    await harness.waitForText("diff context: 1 line");
  });

  test(") and ( nudge the rename-similarity threshold, clamping at 5", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    // From git's 50% default: up one, then back down past it.
    await harness.type(")");
    await harness.waitForText("rename similarity: 55%");
    await harness.type("(");
    await harness.waitForText("rename similarity: 50%");
    await harness.type("(");
    await harness.waitForText("rename similarity: 45%");
    // Down to the floor in steps of 5.
    for (const expected of ["40", "35", "30", "25", "20", "15", "10", "5"]) {
      await harness.type("(");
      await harness.waitForText(`rename similarity: ${expected}%`);
    }
    // One more ( is swallowed by the clamp; a ) then reports 10%, proving it
    // stopped at 5 rather than dropping below it.
    await harness.type("(");
    await harness.type(")");
    await harness.waitForText("rename similarity: 10%");
  });

  test(") nudging the rename threshold re-renders the diff, not just the toast", async () => {
    const repo = createFixtureRepo();
    const rows = Array.from({ length: 20 }, (_, i) => `row${String(i).padStart(2, "0")}`);
    repo.write("old.txt", rows.join("\n") + "\n");
    repo.git("add -A");
    repo.git('commit -qm "seed old.txt"');
    // A commit that renames old.txt → new.txt while rewriting the bottom ~20%
    // of its lines: git reports ~73% similar — a rename at the 50% default, an
    // add+delete once the threshold climbs past it. The changes sit at the
    // BOTTOM so the untouched top line (row00) falls outside the rename view's
    // hunk, yet reappears the moment the pair splits into a full delete + add.
    repo.git("mv old.txt new.txt");
    const edited = rows.map((row, i) => (i >= 16 ? `CHANGED${i}` : row)).join("\n") + "\n";
    repo.write("new.txt", edited);
    repo.git("add -A");
    repo.git('commit -qm "rename old.txt"');

    harness = await launchApp(repo);
    await harness.waitForText("rename old.txt");
    // Jump to the Commits panel: the commit view folds the rename threshold
    // into its cache key, so it re-renders live on a )/( nudge.
    await harness.press("4");
    // The rename renders: the modified tail is on screen…
    await harness.waitForText("CHANGED16");
    // …but the untouched first line is outside the rename hunk, so absent.
    expect(harness.screen()).not.toContain("row00");

    // Nudge from 50% up to 90%. If the )-nudge only emitted the toast (the
    // core/diffs module-sync + reload effect broken), the diff would stay a
    // rename and row00 would never appear — the toast alone still ticks to 90%.
    for (const pct of [55, 60, 65, 70, 75, 80, 85, 90]) {
      await harness.type(")");
      await harness.waitForText(`rename similarity: ${pct}%`);
    }
    // Above 90% the pair is a full delete + add: the whole old file renders,
    // row00 included — proof the nudge reached core/diffs and forced a reload.
    await harness.waitForText("row00");
  });

  test("ctrl+w hides whitespace-only changes in the diff view", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("README.md", "#  fixture\n"); // whitespace-only edit
    harness = await launchApp(repo);
    // The working-tree overview shows the whitespace-only hunk.
    await harness.waitForText("#  fixture");

    await harness.press("w", { ctrl: true });
    await harness.waitForText("hiding whitespace changes");
    await harness.waitForGone("#  fixture");

    await harness.press("w", { ctrl: true });
    await harness.waitForText("showing whitespace changes");
    await harness.waitForText("#  fixture");
  });

  test("e opens the resolved editor on the file; staging e passes the cursor line", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    // A fake editor recording its argv, installed as repo-local core.editor
    // (the top of the guess chain, so ambient $EDITOR can't interfere). Both
    // files live OUTSIDE the repo so they never show up as untracked rows.
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "stage-fake-editor-"));
    const marker = path.join(outside, "editor-args.txt");
    const fake = path.join(outside, "fake-editor.sh");
    fs.writeFileSync(fake, `#!/bin/sh\necho "$@" > ${JSON.stringify(marker)}\n`);
    fs.chmodSync(fake, 0o755);
    repo.git(`config core.editor ${JSON.stringify(fake)}`);
    repo.write("src/app.ts", "const changed = 1;\n");
    harness = await launchApp(repo);
    await harness.waitForText("src/app.ts");

    // The handler resolves the editor asynchronously (a real `git config`
    // spawn) — poll the marker instead of trusting one settled frame.
    const markerContent = async (expected: string) => {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (fs.existsSync(marker) && fs.readFileSync(marker, "utf8").trim() === expected) {
          return fs.readFileSync(marker, "utf8").trim();
        }
        await Bun.sleep(20);
      }
      return fs.existsSync(marker) ? fs.readFileSync(marker, "utf8").trim() : "<no marker>";
    };

    await harness.press("2");
    await harness.press("e");
    expect(await markerContent("-- src/app.ts")).toBe("-- src/app.ts");

    // The staging editor's e edits at the CURSOR's line. "other side" is a
    // staging-only footer hint — "@@" already shows in the browse diff, so it
    // can't prove the editor opened.
    await harness.press("RETURN");
    await harness.waitForText("other side");
    await harness.press("j"); // off the hunk header onto its first line
    await harness.press("e");
    expect(await markerContent("+1 -- src/app.ts")).toBe("+1 -- src/app.ts");
    fs.rmSync(outside, { recursive: true, force: true });
  });
});

describe("range select", () => {
  test("v anchors in commits; j extends; d drops the span in one rebase", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "b.txt", "b\n", "add b");
    seedCommit(repo, "c.txt", "c\n", "add c");
    seedCommit(repo, "d.txt", "d\n", "add d");
    harness = await launchApp(repo);
    await harness.waitForText("add d");

    await harness.press("4");
    await harness.press("<"); // newest (add d)
    await harness.press("v");
    await harness.waitForText("1 selected");
    await harness.press("j"); // sticky: plain movement extends
    await harness.waitForText("2 selected");
    await harness.press("d");
    await harness.waitForText("Drop commits?");
    await harness.waitForText("2 commits");
    await harness.press("y");
    await harness.waitForText("dropped 2 commits");

    expect(repo.git("log --format=%s").trim().split("\n")).toEqual(["add b", "initial commit"]);
    // The range cleared with the verb.
    expect(harness.screen()).not.toContain("selected");
  });

  test("s on a span squashes it into the commit below with messages combined", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "b.txt", "b\n", "add b");
    seedCommit(repo, "c.txt", "c\n", "add c");
    seedCommit(repo, "d.txt", "d\n", "add d");
    harness = await launchApp(repo);
    await harness.waitForText("add d");

    await harness.press("4");
    await harness.press("<");
    await harness.press("ARROW_DOWN", { shift: true }); // J starts the range without v
    await harness.waitForText("2 selected");
    await harness.press("s");
    await harness.waitForText("Squash commits?");
    await harness.press("y");
    await harness.waitForText("squashed 2 commits");

    expect(repo.git("log --format=%s").trim().split("\n")).toEqual(["add b", "initial commit"]);
    const message = repo.git("log -1 --format=%B");
    expect(message).toContain("add c");
    expect(message).toContain("add d");
    expect(fs.existsSync(path.join(repo.root, "d.txt"))).toBe(true);
  });

  test("space stages a file span; esc clears the range before the filter", async () => {
    // Substring filter semantics pinned (the test is about RANGE mechanics).
    process.env["STAGE_NO_FFF"] = "1";
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("src/app.ts", "changed a\n");
    repo.write("README.md", "changed b\n");
    repo.write("zz.txt", "new\n");
    harness = await launchApp(repo);
    await harness.waitForText("zz.txt");

    await harness.press("2");
    await harness.press("<"); // rows sort deterministically by path
    // In the FILES panel v is the view cycle (its own binding wins), so the
    // range gesture here is shift+j — by design.
    await harness.press("ARROW_DOWN", { shift: true });
    await harness.waitForText("2 selected");
    await harness.press(" ");
    await harness.waitForText("staged 2 selected files");
    const staged = repo.git("diff --cached --name-only").trim().split("\n").sort();
    expect(staged).toEqual(["README.md", "src/app.ts"]);

    // esc peel order: an active range goes first, the filter survives it.
    await harness.press("/");
    await harness.type("zz");
    await harness.press("RETURN");
    await harness.press("ARROW_DOWN", { shift: true });
    await harness.waitForText("1 selected"); // one visible row: J clamps to it
    await harness.press("ESCAPE");
    await harness.waitForGone("1 selected");
    expect(harness.screen()).toContain("zz"); // the filter is still applied
  });

  test("d discards a file span behind one counted confirm", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("src/app.ts", "dirty\n");
    repo.write("README.md", "dirty\n");
    harness = await launchApp(repo);
    await harness.waitForText("README.md");

    await harness.press("2");
    await harness.press("<");
    await harness.press("ARROW_DOWN", { shift: true }); // files-panel range gesture
    await harness.waitForText("2 selected");
    await harness.press("d");
    await harness.waitForText("Discard selected files?");
    await harness.waitForText("2 files");
    await harness.press("y");
    await harness.waitForText("discarded 2 files");

    expect(repo.git("status --porcelain").trim()).toBe("");
    expect(fs.readFileSync(path.join(repo.root, "README.md"), "utf8")).toBe("# fixture\n");
  });

  test("the anchor follows its ITEM across a refresh that inserts rows above it", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("mm.txt", "m\n");
    repo.write("nn.txt", "n\n");
    harness = await launchApp(repo);
    await harness.waitForText("nn.txt");

    // Anchor a 2-row span on mm+nn (rows sort by path: README, mm, nn, src/…
    // — wait: flat rows sort untracked with the rest by path; select by
    // filter to be exact).
    await harness.press("2");
    await harness.press("/");
    await harness.type("txt");
    await harness.press("RETURN"); // narrowed: mm.txt, nn.txt
    await harness.press("<");
    await harness.press("ARROW_DOWN", { shift: true }); // files-panel range gesture
    await harness.waitForText("2 selected");

    // A new file that sorts FIRST lands via the fs watcher: with an
    // index-frozen anchor the span would silently swing onto it, and the
    // stage below would grab a file the user never selected.
    // Generous budget: this wait races the fs watcher, which lags under
    // full-suite load (the openLog budget story).
    repo.write("aa.txt", "a\n");
    await harness.waitForText("aa.txt", 150);
    await harness.waitForText("2 selected"); // span survived, same size

    await harness.press(" ");
    await harness.waitForText("staged 2 selected files");
    const staged = repo.git("diff --cached --name-only").trim().split("\n").sort();
    expect(staged).toEqual(["mm.txt", "nn.txt"]); // NOT aa.txt
  });

  test("tree mode: an expanded dir row in the span contributes nothing extra", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("src/app.ts", "one\n");
    repo.write("src/other.ts", "two\n");
    repo.write("src/third.ts", "three\n");
    harness = await launchApp(repo);
    await harness.waitForText("src/app.ts");

    await harness.press("2");
    await harness.press("`"); // tree view: src/ dir row + its three children
    await harness.waitForText("▾  src/");
    await harness.press("<"); // the dir row
    await harness.press("ARROW_DOWN", { shift: true }); // span = [src/ (expanded), app.ts]
    await harness.waitForText("2 selected");
    await harness.press(" ");
    // Only the highlighted FILE row stages: the expanded dir's other children
    // render as their own (unhighlighted) rows and must not ride along.
    await harness.waitForText("staged 1 selected file");
    expect(repo.git("diff --cached --name-only").trim()).toBe("src/app.ts");
  });

  test("t on a span reverts every commit in it", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "b.txt", "b\n", "add b");
    seedCommit(repo, "c.txt", "c\n", "add c");
    harness = await launchApp(repo);
    await harness.waitForText("add c");

    await harness.press("4");
    await harness.press("<");
    await harness.press("v");
    await harness.press("j");
    await harness.waitForText("2 selected");
    await harness.press("t");
    await harness.waitForText("Revert commits?");
    await harness.press("y");
    await harness.waitForText("reverted 2 commits");

    const log = repo.git("log --format=%s").trim().split("\n");
    expect(log[0]).toContain('Revert "add b"');
    expect(log[1]).toContain('Revert "add c"');
    expect(fs.existsSync(path.join(repo.root, "b.txt"))).toBe(false);
    expect(fs.existsSync(path.join(repo.root, "c.txt"))).toBe(false);
  });

  test("v anchors a range in the files panel; ctrl+v cycles the view", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("src/app.ts", "changed\n");
    harness = await launchApp(repo);
    await harness.waitForText("src/app.ts");

    await harness.press("2");
    // lazygit's v. This panel is the only one with rangeSelect: true, so the
    // anchor was unreachable while files.viewFile held the key.
    await harness.press("v");
    await harness.waitForText("1 selected");
    expect(harness.screen()).not.toContain("src/app.ts (file)");

    await harness.press("ESCAPE");
    await harness.waitForGone("1 selected");
    await harness.press("v", { ctrl: true });
    await harness.waitForText("src/app.ts (file)");
  });

  test("d deletes a branch span, force-flagging the unmerged ones", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("branch doomed-merged");
    repo.git("checkout -qb doomed-ahead");
    seedCommit(repo, "extra.txt", "x\n", "unmerged work");
    repo.git("checkout -q main");
    harness = await launchApp(repo);
    await harness.waitForText("doomed-merged");

    await harness.press("3");
    // Narrow to the doomed pair: the range covers the WHOLE narrowed list,
    // so same-second branch-order ties can't change what gets deleted.
    await harness.press("/");
    await harness.type("doomed");
    await harness.press("RETURN");
    await harness.press("<");
    await harness.press("v");
    await harness.press("j");
    await harness.waitForText("2 selected");
    await harness.press("d");
    await harness.waitForText("Delete branches?");
    await harness.waitForText("doomed-ahead"); // named as the unmerged one
    await harness.press("y");
    await harness.waitForText("deleted 2 branches");

    expect(repo.git("branch --format='%(refname:short)'").trim()).toBe("main");
  });

  test("d drops a stash span in descending order", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("src/app.ts", "one\n");
    repo.git("stash push -q -m first");
    repo.write("src/app.ts", "two\n");
    repo.git("stash push -q -m second");
    harness = await launchApp(repo);
    await harness.waitForText("second");

    await harness.press("5");
    await harness.press("<");
    await harness.press("v");
    await harness.press("j");
    await harness.waitForText("2 selected");
    await harness.press("d");
    await harness.waitForText("Drop stashes?");
    await harness.press("y");
    await harness.waitForText("dropped 2 stashes");

    expect(repo.git("stash list").trim()).toBe("");
  });

  test("t reverts (lazygit's key); v no longer does", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "b.txt", "b\n", "add b");
    harness = await launchApp(repo);
    await harness.waitForText("add b");

    await harness.press("4");
    await harness.press("v"); // range toggle now
    await harness.waitForText("1 selected");
    expect(harness.screen()).not.toContain("Revert commit?");
    await harness.press("ESCAPE");
    // Await esc's observable before the next key (the recorded esc-window
    // alt-chord hazard), or esc+t can merge and both vanish.
    await harness.waitForGone("1 selected");
    await harness.press("t");
    await harness.waitForText("Revert commit?");
    await harness.press("y");
    await harness.waitForText("reverted");
    expect(repo.git("log -1 --format=%s")).toContain("Revert");
  });
});

describe("lazygit parity: commits-panel verbs (K17)", () => {
  test("n branches off the SELECTED commit, not HEAD", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const initial = repo.git("rev-parse HEAD").trim();
    seedCommit(repo, "b.txt", "b\n", "add b");
    harness = await launchApp(repo);
    await harness.waitForText("add b");

    await harness.press("4");
    await harness.press("j"); // the older commit ("initial commit")
    await harness.press("n");
    await harness.waitForText("New branch off");
    await harness.type("from-older");
    await harness.press("RETURN");
    await harness.waitForText("switched to new branch from-older");

    // The branch points at the SELECTED commit — a HEAD-based create would
    // pass this test's existence check but not this one.
    expect(repo.git("rev-parse from-older").trim()).toBe(initial);
  });

  test("e opens the plan with that commit pre-tagged edit; HEAD refuses", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "b.txt", "b\n", "add b");
    seedCommit(repo, "c.txt", "c\n", "add c");
    harness = await launchApp(repo);
    await harness.waitForText("add c");

    await harness.press("4");
    // On HEAD it refuses rather than opening a one-commit plan.
    await harness.press("e");
    await harness.waitForText("that is HEAD — A amends it");

    await harness.press("j"); // "add b"
    await harness.press("e");
    // The plan opened AND the SELECTED row is the tagged one. "stops to amend"
    // alone proved nothing — it renders on whichever row carries the tag, so a
    // handler that tagged HEAD (the case the guard above refuses) passed too.
    await harness.waitForText("stops to amend");
    const plan = harness.screen();
    expect(plan).toMatch(/edit\s+[0-9a-f]{7} add b/);
    expect(plan).toMatch(/pick\s+[0-9a-f]{7} add c/);
    // …and the cursor landed on it: J moves the TAGGED row, so the order flips
    // only if the plan opened with the cursor somewhere else.
    await harness.press("j", { shift: true });
    await harness.waitForText("1 edit");
    expect(harness.screen()).toMatch(/edit\s+[0-9a-f]{7} add b/);
    await harness.press("ESCAPE");
    // Cancelled with zero side effects — no rebase ran.
    expect(repo.git("rev-parse --abbrev-ref HEAD").trim()).toBe("main");
    expect(repo.git("log --format=%s -1").trim()).toBe("add c");
  });
});

describe("lazygit parity: J/K scroll the main pane (K10)", () => {
  test("J scrolls the diff while the panel keeps focus and its selection", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    // TWO dirty files, so "the selection never moved" is assertable: a handler
    // that also moved the cursor would swap which diff the pane shows. With one
    // file the panel reads 1/1 and any cursor mutation passed unnoticed.
    repo.write("tall.txt", Array.from({ length: 120 }, (_, i) => `line${i + 1}`).join("\n") + "\n");
    repo.write("other.txt", "SIBLING-ONLY\n");
    harness = await launchApp(repo, { width: 150, height: 30 });
    await harness.waitForText("tall.txt");

    await harness.press("2");
    await harness.waitForText("1/2"); // other.txt, then tall.txt (src/app.ts is committed)
    await harness.press("j"); // onto tall.txt
    await harness.waitForText("line1");

    // Scroll the DIFF from the panel — the round trip through 0 and esc is what
    // this removes. Enough presses to clear a 120-line file's first screen.
    for (let i = 0; i < 20; i += 1) {
      await harness.press("j", { shift: true });
    }
    await harness.waitForGone("line1");
    const scrolled = harness.screen();
    expect(scrolled).toMatch(/line\d{2}/); // real diff rows, deeper in the file
    // Focus never moved: the files panel still owns the footer…
    expect(scrolled).toContain("stage/unstage");
    // …and neither did the SELECTION: the sibling's content never appears, and
    // the cursor stays on row 3 of 3.
    expect(scrolled).not.toContain("SIBLING-ONLY");
    expect(scrolled).toContain("2/2");

    // …and back up.
    for (let i = 0; i < 20; i += 1) {
      await harness.press("k", { shift: true });
    }
    await harness.waitForText("line1");
  });
});

describe("lazygit parity: r refreshes the files panel (K17)", () => {
  test("r reloads state the watcher never delivers", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo); // clean tree — this test is about a .git/config write
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    // `git remote add` writes ONLY .git/config, which is not in the watcher's
    // GIT_SIGNAL_FILES (core/watcher.ts) — so it is classified git-noise and no
    // refresh can arrive on its own. That is what makes the key observable; the
    // negative control below is the whole point of the test.
    await harness.press("3");
    await harness.press("]");
    await harness.waitForText("no remotes");
    repo.git("remote add origin https://example.com/x.git");
    await Bun.sleep(300);
    expect(harness.screen()).toContain("no remotes"); // control: nothing refreshed it

    // Back to the FILES panel to press it: `r` is rebase in branches.
    await harness.press("2");
    await harness.press("r");
    // The slot remembers its tab, so 3 lands back on Remotes — a second ]
    // would advance to Tags.
    await harness.press("3");
    await harness.waitForText("origin");
  });
});

describe("lazygit parity: the ops menu inside an isolated mode (K1)", () => {
  test("m opens it from the resolve pane, the mode that exists for conflicts", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedMergeConflict(repo);
    harness = await launchApp(repo);
    await harness.waitForText("MERGING");

    // The resolve pane swallows its whole key chain, so the ONLY thing that
    // keeps `m` alive in there is the conflict context's copy of the row. Every
    // other m press in the suite happens with a panel focused, where the global
    // copy serves — deleting the conflict copy left all of them green, in the
    // one mode that exists for resolving conflicts.
    await harness.press("2");
    await harness.press("RETURN");
    await harness.waitForText("Resolve: README.md");
    await harness.press("m");
    await harness.waitForText("merging options");
    expect(harness.screen()).toContain("continue");
    await harness.press("ESCAPE");
    await harness.waitForGone("merging options");
    // …and the pane is still up: the menu did not evict the mode.
    expect(harness.screen()).toContain("Resolve: README.md");
  });
});

describe("lazygit parity: , and . page a list", () => {
  /** Cursor index after ONE page down, in a repo of 61 commits. */
  async function pageStep(height: number): Promise<number> {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    for (let i = 0; i < 60; i += 1) {
      seedCommit(repo, `f${i}.txt`, `${i}\n`, `commit ${i}`);
    }
    harness = await launchApp(repo, { width: 150, height });
    await harness.waitForText("commit 59");
    await harness.press("4");
    await harness.waitForText("1/61");
    await harness.press(".");
    const at = Number(/(\d+)\/61/.exec(harness.screen())?.[1] ?? "0");
    await harness.press(",");
    await harness.waitForText("1/61"); // and back up, clamping at the top
    await harness.dispose();
    harness = null;
    return at - 1;
  }

  test("a page is the panel's VISIBLE rows, so it grows with the terminal", async () => {
    // Two heights in one test on purpose: any fixed step (including the
    // fallback for a panel that has not laid out yet) gives the SAME number
    // twice, so this is what proves the height is really being read.
    const short = await pageStep(30);
    const tall = await pageStep(50);
    expect(short).toBeGreaterThan(1);
    expect(tall).toBeGreaterThan(short);
  }, 30000);

  test("`,` pages instead of opening settings, which moved to `;`", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "b.txt", "b\n", "add b");
    harness = await launchApp(repo);
    await harness.waitForText("add b");

    await harness.press("4");
    await harness.press(",");
    expect(harness.screen()).not.toContain("Settings");
    await harness.press(";");
    await harness.waitForText("Settings");
  });
});
