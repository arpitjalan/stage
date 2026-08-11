/**
 * End-to-end TUI regression tests: the real <App> against real git repos,
 * driven through the real key parser, asserted on the real character frame.
 * These freeze the behaviors code reviews kept re-litigating.
 */

import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { flushStateWrites, readState } from "../src/core/state";
import { checkForUpdate } from "../src/updateCheck";
import {
  createFixtureRepo,
  launchApp,
  seedBasicRepo,
  seedMergeConflict,
  type AppHarness,
} from "./harness";

let harness: AppHarness | null = null;

afterEach(async () => {
  await harness?.dispose();
  harness = null;
});

async function launchDirtyRepo(options: { width?: number; height?: number } = {}) {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write(
    "src/app.ts",
    fs.readFileSync(path.join(repo.root, "src/app.ts"), "utf8") + "const extra = 2;\n",
  );
  repo.write("notes.txt", "an untracked note\n");
  harness = await launchApp(repo, options);
  await harness.waitForText("src/app.ts");
  return harness;
}

describe("boot", () => {
  test("renders panels, footer hints, and the working-tree state", async () => {
    // Wide enough that the full files-context hint list fits the footer
    // (includes l/→ focus diff after enter was claimed by edit hunks).
    const app = await launchDirtyRepo({ width: 200 });
    const frame = await app.waitForText("[2] Files");
    expect(frame).toContain("[1] Status");
    expect(frame).toContain("[3] Branches");
    expect(frame).toContain("[4] Commits");
    expect(frame).toContain("[5] Stash");
    expect(frame).toContain("main");
    expect(frame).toContain("notes.txt");
    // Footer is generated from the keymap table for the files context.
    expect(frame).toContain("space stage/unstage");
    expect(frame).toContain("0 focus diff"); // lazygit's focusMainView; l/→ move panels now
    expect(frame).toContain("? help");
  });

  test("a backslash filename renders undoubled through git's quoted diff header", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    // Tracked + modified so the diff comes from REAL git, which C-quotes the
    // header ("a/back\\slash.txt") — the renderer must decode it back.
    repo.write("back\\slash.txt", "one\n");
    repo.git("add .");
    repo.git('commit -qm "add backslash file"');
    repo.write("back\\slash.txt", "two\n");
    harness = await launchApp(repo, { width: 170 });

    const frame = await harness.waitForText("back\\slash.txt");
    expect(frame).not.toContain("back\\\\slash.txt");

    await harness.press("j"); // ensure selecting/rendering the diff also works
    expect(harness.screen()).not.toContain("\\\\");
  });

  test("small terminals get the too-small notice instead of a broken layout", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo, { width: 50, height: 10 });
    await harness.waitForText("terminal too small");
  });
});

describe("staging editor", () => {
  test("enter opens the editor; panel-jump keys are isolated while it is open", async () => {
    const app = await launchDirtyRepo();
    await app.waitForText("src/app.ts");
    await app.press("RETURN"); // enter → staging editor for the selected file
    const frame = await app.waitForText("Staging: src/app.ts");
    expect(frame).toContain("UNSTAGED");
    expect(frame).toContain("space stage/unstage"); // staging footer

    // Keyboard isolation: 3 must NOT focus the branches panel mid-edit.
    await app.press("3");
    expect(app.screen()).toContain("Staging: src/app.ts");

    // esc leaves the editor.
    await app.press("ESCAPE"); //");
    await app.waitForGone("Staging: src/app.ts");
  });

  test("w in staging notices that code nav needs the read view", async () => {
    const app = await launchDirtyRepo();
    await app.waitForText("src/app.ts");
    await app.press("RETURN");
    await app.waitForText("Staging: src/app.ts");
    await app.press("w");
    await app.waitForText("code nav not available in staging");
    // Still in staging — the notice is guidance, not an exit.
    expect(app.screen()).toContain("Staging: src/app.ts");
  });

  test("space stages the hunk — verified against the real index", async () => {
    const app = await launchDirtyRepo();
    await app.waitForText("src/app.ts");
    await app.press("RETURN");
    await app.waitForText("Staging: src/app.ts");
    await app.press(" "); // cursor starts on the hunk header → stage whole hunk
    // The editor auto-exits when the unstaged side empties.
    await app.waitForGone("Staging: src/app.ts");

    const staged = app.repo.git("diff --cached --numstat");
    expect(staged).toContain("src/app.ts");
    expect(app.repo.git("diff --numstat")).not.toContain("src/app.ts");
  });
});

describe("committing", () => {
  test("c opens the modal, ctrl+s commits, subject lands in git log", async () => {
    const app = await launchDirtyRepo();
    await app.waitForText("src/app.ts");
    await app.press(" "); // stage selected file
    // Wait for the REFRESHED state, not just the notice: the "staged …"
    // notice fires before the status reload lands, and c refuses while
    // stagedCount is still 0 (a race only CPU contention makes visible).
    await app.waitForText("1 staged");
    await app.press("c");
    await app.waitForText("Commit 1 staged file");
    await app.type("tui test commit");
    await app.press("s", { ctrl: true });
    await app.waitForText("committed: tui test commit");
    expect(app.repo.git("log -1 --format=%s")).toContain("tui test commit");
  });

  test("a failing pre-commit hook keeps the modal and the typed message alive", async () => {
    const app = await launchDirtyRepo();
    await app.waitForText("src/app.ts");
    const hookDir = path.join(app.repo.root, ".git", "hooks");
    fs.mkdirSync(hookDir, { recursive: true });
    fs.writeFileSync(path.join(hookDir, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });

    await app.press(" ");
    await app.waitForText("1 staged"); // refreshed state, not the notice (see above)
    await app.press("c");
    await app.waitForText("Commit 1 staged file");
    await app.type("doomed message");
    await app.press("s", { ctrl: true });

    // The failure notice appears while the modal (and message) survive.
    const frame = await app.waitForText("✗");
    expect(frame).toContain("doomed message");
    expect(frame).toContain("Commit 1 staged file");
  });
});

describe("conflicts", () => {
  test("banner, conflict lens, and the ops-menu hint during a merge conflict", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedMergeConflict(repo);
    harness = await launchApp(repo);

    const frame = await harness.waitForText("MERGING");
    expect(frame).toContain("m for options"); // the banner names the ONE route out
    expect(frame).toContain("m merge/rebase options"); // …and so does the footer
    expect(frame).toContain("UU README.md");
    // The conflict LENS: current vs incoming blocks with marker labels in the
    // section header — never raw marker soup (labels render uppercased).
    const preview = await harness.waitForText("⊖ HEAD · ⊕ SIDE");
    expect(preview).toContain("# fixture MAIN"); // the current side, kept visible
    expect(preview).toContain("# fixture SIDE"); // the incoming side
    expect(preview).not.toContain("<<<<<<<");
    // The commits-panel "x reset" hint must not be advertised during conflicts.
    expect(preview).not.toContain("x reset");
  });

  test("a conflict without markers (delete/modify) falls back to raw content", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("checkout -qb side");
    repo.write("README.md", "# fixture SIDE\n");
    repo.git('commit -qam "side edit"');
    repo.git("checkout -q main");
    repo.git("rm -q README.md");
    repo.git('commit -qm "main deletes readme"');
    try {
      repo.git("merge side");
    } catch {
      // Expected: modify/delete conflict, no markers in the worktree file.
    }
    harness = await launchApp(repo);

    await harness.waitForText("MERGING");
    const preview = await harness.waitForText("CONFLICTED — RESOLVE MARKERS, THEN STAGE");
    expect(preview).toContain("# fixture SIDE"); // the surviving version, as content
    expect(preview).not.toContain("⊖");
  });

  test("v on a conflicted file shows the whole file through the lens, both sides", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedMergeConflict(repo);
    harness = await launchApp(repo);
    await harness.waitForText("UU README.md");

    await harness.press("v", { ctrl: true }); // files default cycles to HINTS — the lens must
    await harness.waitForText("README.md (file)"); // force in-place instead
    const frame = await harness.waitForText("⊖ HEAD · ⊕ SIDE");
    expect(frame).toContain("# fixture MAIN"); // hints would have hidden this
    expect(frame).toContain("# fixture SIDE");
    expect(frame).not.toContain("<<<<<<<");
  });

  test("the ops menu aborts the merge after confirmation", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedMergeConflict(repo);
    harness = await launchApp(repo);
    await harness.waitForText("MERGING");

    await harness.press("m"); // lazygit's ops menu
    await harness.waitForText("merging options");
    await harness.press("a"); // abort, by item shortcut
    await harness.waitForText("Abort merging?");
    await harness.press("y");
    await harness.waitForText("aborted merging");
    expect(fs.existsSync(path.join(repo.root, ".git", "MERGE_HEAD"))).toBe(false);
  });
});

describe("modals and help", () => {
  test("? opens the generated keyboard reference; esc closes it", async () => {
    const app = await launchDirtyRepo();
    await app.waitForText("[2] Files");
    await app.press("?");
    const frame = await app.waitForText("keyboard reference");
    // The reference outgrows the default test terminal, so the scroll hint
    // must advertise it (it only renders when content is clipped).
    expect(frame).toContain("j/k scroll");
    // The reference is searchable and nothing else says so; [Esc] top right is
    // the close affordance, so the footer does not repeat it.
    expect(frame).toContain("/ filter");
    expect(frame).not.toContain("esc close");
    // The reference outgrows the default test terminal; j scrolls the rest
    // in. Adaptive (new sections keep shifting the fold): press until seen.
    const scrollTo = async (needle: string) => {
      for (let step = 0; step < 60 && !app.screen().includes(needle); step += 1) {
        await app.press("j");
      }
      await app.waitForText(needle);
    };
    await scrollTo("Filter input");
    await scrollTo("Files panel");
    await scrollTo("Staging editor");
    await app.press("");
    await app.waitForGone("keyboard reference");
  });

  test("/ narrows the reference by key as well as label, and keeps the headings", async () => {
    const app = await launchDirtyRepo();
    await app.waitForText("[2] Files");
    await app.press("?");
    await app.waitForText("keyboard reference");

    await app.type("/stash");
    // The count replaces [Esc] once a query exists, and says how much is hidden.
    const narrowed = await app.waitForText("/stash");
    expect(narrowed).toMatch(/\d+\/\d+/);
    expect(narrowed).not.toContain("[Esc]");
    // With the corner showing the count, esc is the one hint worth carrying —
    // and here it CLEARS rather than closes, which is not guessable.
    expect(narrowed).toContain("esc clear");
    // Headings survive: the same key means different things per context, which
    // is most of what this table is for.
    expect(narrowed).toContain("Files panel");
    // Rows that do not match are gone.
    expect(narrowed).not.toContain("cycle file view");

    // The KEY is searchable, not just the label.
    for (let i = 0; i < "stash".length; i += 1) {
      await app.press("BACKSPACE");
    }
    await app.type("ctrl+v");
    const byKey = await app.waitForText("/ctrl+v");
    expect(byKey).toContain("cycle file view");
    expect(byKey).not.toContain("stash options");
    // A group left with no matching rows goes entirely, heading included.
    // "Global" is HELP_SECTIONS' FIRST entry and carries no ctrl+v, so a kept
    // empty group would put its heading at the top of the list — visible.
    expect(byKey).not.toContain("Global");

    // enter commits the query: printable keys stop being text, so j scrolls.
    await app.press("RETURN");
    await app.press("j");
    expect(app.screen()).toContain("/ctrl+v");

    // Two-step esc: the first clears the kept query, only the second closes.
    await app.press("");
    await app.waitForGone("/ctrl+v");
    expect(app.screen()).toContain("keyboard reference");
    await app.press("");
    await app.waitForGone("keyboard reference");
  });

  test("a filter with a single match keeps that row on screen", async () => {
    const app = await launchDirtyRepo();
    await app.waitForText("[2] Files");
    await app.press("?");
    await app.waitForText("keyboard reference");
    // "whitespace" matches exactly one row. The modal must size itself for
    // the footer hint rows the query adds — undercounted, they squeeze the
    // scrollbox below its content and the lone match hides behind the
    // group's blank spacer, with no scrollbar to say anything is there.
    await app.type("/whitespace");
    const frame = await app.waitForText("/whitespace");
    expect(frame).toContain("Global");
    expect(frame).toContain("toggle whitespace");
  });

  test("destructive discard asks for confirmation and reverts on y", async () => {
    const app = await launchDirtyRepo();
    await app.waitForText("src/app.ts");
    await app.press("d");
    // No staged half, so there is nothing to choose between — straight to the
    // confirm, which now says it takes everything.
    await app.waitForText("Discard all changes in this file?");
    await app.press("y");
    await app.waitForText("discarded src/app.ts");
    expect(app.repo.git("diff --numstat")).not.toContain("src/app.ts");
  });

  test("d on a STAGED file discards it — the reported no-op", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const committed = repo.git("show HEAD:src/app.ts");
    repo.write("src/app.ts", `${committed}const extra = 2;\n`);
    repo.git("add src/app.ts"); // staged BEFORE launch, so the app sees "M ."
    harness = await launchApp(repo);
    await harness.waitForText("M. src/app.ts");

    await harness.press("d");
    // Staged with nothing unstaged: lazygit's menu, with its unstaged-only item
    // inert because the distinction means nothing in this state.
    await harness.waitForText("Discard changes in src/app.ts");
    await harness.press("j");
    await harness.press("RETURN");
    await harness.waitForText("nothing unstaged in this file");

    await harness.press("k");
    await harness.press("RETURN");
    await harness.waitForText("Discard all changes in this file?");
    // requireYes: the menu was picked with Enter, so a repeat Enter must NOT
    // carry through into losing staged work.
    await harness.press("RETURN");
    expect(harness.screen()).toContain("Discard all changes in this file?");
    expect(repo.git("status --porcelain=v1")).toContain("src/app.ts");

    await harness.press("y");
    await harness.waitForText("discarded src/app.ts");

    // The whole point: the staged change is GONE, not merely unstaged.
    expect(repo.git("status --porcelain=v1")).not.toContain("src/app.ts");
    expect(fs.readFileSync(path.join(repo.root, "src/app.ts"), "utf8")).toBe(committed);
  });
});

describe("refresh", () => {
  test("R reloads externally-made changes", async () => {
    const app = await launchDirtyRepo();
    await app.waitForText("notes.txt");
    app.repo.write("brand-new.txt", "hello\n");
    await app.type("R"); // refresh (uppercase, lazygit parity)
    await app.waitForText("brand-new.txt");
  });

  // The refresh SPLIT (worktree vs full): these drive the REAL fs watcher — no
  // manual R — so they prove each class's loaders actually run. Generous wait
  // budgets absorb the 300ms debounce + git spawns under sharded CPU contention.
  test("a worktree file save refreshes files panel and status header (worktree class)", async () => {
    const app = await launchDirtyRepo();
    await app.waitForText("1 new"); // notes.txt is the only untracked file
    app.repo.write("brand-new.txt", "hello\n");
    // Files panel reloaded (listRepoFiles) AND status recounted (loadStatus) —
    // both worktree-class loaders — with no R keypress.
    await app.waitForText("brand-new.txt", 120);
    await app.waitForText("2 new", 120);
  });

  test("an externally-created branch still appears (full class — over-gating guard)", async () => {
    const app = await launchDirtyRepo();
    await app.waitForText("main"); // branches panel populated
    // `git branch` writes .git/refs/heads/… → a .git SIGNAL → the burst is
    // "full", so loadBranches runs. If the split mis-classified this as
    // worktree, the branch would never appear — the failure mode this guards.
    app.repo.git("branch feature-xyz");
    await app.waitForText("feature-xyz", 120);
  });

  test("an external commit updates the commits panel (full class)", async () => {
    const app = await launchDirtyRepo();
    await app.waitForText("initial commit");
    app.repo.git("add -A");
    app.repo.git('commit -qm "zzexternalmark"');
    // A commit UPDATES an existing loose ref via rename-into-place; macOS
    // fs.watch delivers new-ref-file CREATION (see the branch test above) but
    // not that in-place update reliably in the tmpdir test env, so this drives
    // the deterministic R path. It still proves the FULL batch reloads commits
    // (loadCommits) — the watcher's own commit→"full" classification is pinned
    // by watcher.test.ts's ".git ref write is the FULL class" case.
    await app.type("R");
    await app.waitForText("zzexternalmark", 120);
  });
  test("shrinking below the minimum size shows the notice instead of crashing", async () => {
    // REGRESSION: the too-small guard used to be an EARLY RETURN placed above
    // six of App's hooks (activeHints, cmdlogVersion, the slot-tab memos).
    // Rendering it therefore skipped those hooks, so SHRINKING past the
    // threshold made App render fewer hooks than the previous pass and React
    // killed the process with "Rendered fewer hooks than expected". Mounting
    // small never tripped it — the count was lower but consistent — so only a
    // resize showed it, which is why a split terminal pane surfaced it in
    // normal use. The guard now returns from the bottom, below every hook.
    const app = await launchDirtyRepo();
    await app.waitForText("[1] Status");

    // 70x14 is the minimum; 60 is under it on the width axis.
    await app.resize(60);
    await app.waitForText("terminal too small");

    // …and it is a RENDER, not a corpse: widening brings the app back. A crash
    // here would have torn the renderer down and this would never repaint.
    await app.resize(120);
    await app.waitForText("[1] Status");
  });
});

describe("update notice", () => {
  // No mock checker: a real Bun server stands in for the release manifest, so
  // the parse, the version compare, the state file and the throttle all run
  // for REAL. Only the packaged-build gate is forced — a test run is by
  // definition not a compiled binary.
  let server: ReturnType<typeof Bun.serve> | null = null;
  const savedLatestUrl = process.env["STAGE_MANIFEST_URL"];

  afterEach(() => {
    void server?.stop(true);
    server = null;
    if (savedLatestUrl === undefined) {
      delete process.env["STAGE_MANIFEST_URL"];
    } else {
      process.env["STAGE_MANIFEST_URL"] = savedLatestUrl;
    }
  });

  /** Serve the manifest the Worker publishes. A `tag` of null serves the
   *  no-release answer: the 404 body the Worker sends before a release has
   *  published one. */
  function serveRelease(tag: string | null) {
    server = Bun.serve({
      port: 0,
      fetch: () =>
        tag === null
          ? new Response(JSON.stringify({ error: "no manifest published" }), { status: 404 })
          : new Response(JSON.stringify({ version: tag.replace(/^v/, ""), tag, assets: {} })),
    });
    process.env["STAGE_MANIFEST_URL"] = `http://localhost:${server.port}/latest.json`;
  }

  async function launchAgainstRelease(
    tag: string | null,
    options: { updateCheck?: boolean; currentVersion?: string; execPath?: string } = {},
  ) {
    serveRelease(tag);
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("notes.txt", "an untracked note\n");
    harness = await launchApp(repo, {
      updateCheck: options.updateCheck ?? true,
      checkUpdate: () =>
        checkForUpdate({
          packaged: true,
          currentVersion: options.currentVersion ?? "0.1.0",
          execPath: options.execPath ?? "/usr/local/bin/stage",
        }),
    });
    await harness.waitForText("notes.txt");
    return harness;
  }

  test("a newer published tag reports through the footer notice", async () => {
    const app = await launchAgainstRelease("v0.2.0");

    const frame = await app.waitForText("stage v0.2.0 available");
    expect(frame).toContain("stage update");
    // It IS the footer notice, so it takes the hint row for its lifetime —
    // the cost this placement accepts (see useUpdateCheck).
    expect(frame).not.toContain("toggle all");
    expect(frame).toContain("[1] Status");
  });

  test("the hints come back once the notice times out", async () => {
    const app = await launchAgainstRelease("v0.2.0");
    await app.waitForText("stage v0.2.0 available");

    // NOTICE_TIMEOUT_MS is 3s; the harness polls, so this is a real wait.
    expect(await app.waitForGone("stage v0.2.0 available", 150)).toContain("toggle all");
  });

  test("the notice names the owning package manager instead of stage update", async () => {
    const app = await launchAgainstRelease("v0.2.0", {
      execPath: "/opt/homebrew/Cellar/stage/0.1.0/bin/stage",
    });

    expect(await app.waitForText("brew update && brew upgrade stage")).toContain("v0.2.0");
  });

  test("nothing is said when the published tag is the running version", async () => {
    const app = await launchAgainstRelease("v0.1.0");
    expect(app.screen()).not.toContain("available");
  });

  test("nothing is said when the repository has no releases", async () => {
    const app = await launchAgainstRelease(null);
    expect(app.screen()).not.toContain("available");
  });

  test("the setting off means the release is never fetched", async () => {
    const app = await launchAgainstRelease("v9.9.9", { updateCheck: false });
    expect(app.screen()).not.toContain("v9.9.9");
    // The check never ran, so it left no timestamp to throttle the next launch.
    expect((await readState()).lastUpdateCheck).toBeUndefined();
  });

  test("a check records its timestamp in the shared state file", async () => {
    const app = await launchAgainstRelease("v0.2.0");
    await app.waitForText("stage v0.2.0 available");
    await flushStateWrites();

    const state = await readState();
    expect(typeof state.lastUpdateCheck).toBe("number");
    // The harness records the open repo on the same file; the merge keeps both.
    expect(state.recentRepos?.length).toBeGreaterThan(0);
  });
});
