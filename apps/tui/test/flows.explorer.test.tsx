/**
 * TUI flow tests: the explorer's ignored layer, row windowing, the fff-served explorer/files filters, and the search panel.
 * Split from flows.test.tsx (same harness contract: real keys in, real
 * frames + git out); the shared afterEach boilerplate repeats per file.
 */

import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  createFixtureRepo,
  gotoOption,
  launchApp,
  seedBasicRepo,
  sidebarOf,
  type AppHarness,
} from "./harness";

let harness: AppHarness | null = null;

afterEach(async () => {
  await harness?.dispose();
  harness = null;
  // Tests that pin the no-engine path set this; never leak it forward.
  delete process.env["STAGE_NO_FFF"];
});

describe("explorer ignored files (stage 1 of the explorer/watcher arc)", () => {
  const seedIgnoredRepo = (repo: ReturnType<typeof createFixtureRepo>) => {
    seedBasicRepo(repo);
    repo.write(".gitignore", "dist/\n.env\n");
    repo.git("add .gitignore");
    repo.git('commit -qm "ignore rules"');
    repo.write("dist/inner.txt", "generated inner content\n");
    // A nested single-subdir chain — the shape whose compression across the
    // lazy boundary was the review HIGH (unbrowsable when merged).
    repo.write("dist/chunks/deep.txt", "deep chunk\n");
    repo.write(".env", "SECRET=1\n");
  };

  test("greyed lazy entries: collapsed dir, expand on enter, file view works", async () => {
    const repo = createFixtureRepo();
    seedIgnoredRepo(repo);
    harness = await launchApp(repo);
    // The git views stay clean: ignored files appear NOWHERE before the
    // explorer opens (status is clean, files panel empty).
    const before = await harness.waitForText("working tree clean");
    expect(before).not.toContain(".env");
    expect(before).not.toContain("dist");

    await harness.press("E");
    const explorer = await harness.waitForText(".env"); // the ignored layer
    expect(explorer).toContain("dist/");
    expect(explorer).not.toContain("inner.txt"); // lazy: contents unread

    // The collapsed ignored dir's contents stay invisible to the filter
    // (the laziness contract; fff's walker honors .gitignore too). The
    // fff-served filter may return weak FUZZY near-misses (.gitignore
    // fuzzy-matches "inner"), so assert on the absence of the real target,
    // not on the "no matches" placeholder.
    await harness.press("/");
    await harness.type("inner");
    await harness.press("RETURN"); // commit so the frame settles
    await Bun.sleep(50);
    expect(harness.screen()).not.toContain("inner.txt");
    await harness.press("ESCAPE");
    await harness.press("ESCAPE");
    await harness.waitForGone("/inner"); // filter chip gone, tree is back

    // Expand the ignored dir (row 0: dirs sort first) — one level reads in:
    // the nested dir arrives as its OWN collapsed row (never compressed into
    // its parent across the lazy boundary), files beside it.
    await harness.press("<");
    await harness.press("RETURN");
    await harness.waitForText("inner.txt");
    expect(harness.screen()).toContain("chunks/");
    expect(harness.screen()).not.toContain("deep.txt"); // still lazy
    await harness.press("j"); // onto the nested chunks/ row
    await harness.press("RETURN");
    await harness.waitForText("deep.txt"); // second level reads on ITS expand
    await harness.press("k");
    await harness.press("k");
    await harness.press("RETURN"); // collapse dist again
    await harness.waitForGone("inner.txt");
    await harness.press("RETURN"); // re-expand
    await harness.waitForText("inner.txt");
    // chunks kept its OWN expansion across the parent's collapse cycle, so
    // the rows are dist ▾ / chunks ▾ / deep.txt / inner.txt.
    await harness.waitForText("deep.txt");
    await harness.press("j");
    await harness.press("j");
    await harness.press("j"); // chunks → deep.txt → inner.txt
    await harness.waitForText("generated inner content"); // file view renders

    // …and now the filter finds the LOADED row.
    await harness.press("/");
    await harness.type("inner");
    await harness.waitForText("inner.txt");
    await harness.press("ESCAPE");
    await harness.press("ESCAPE");
  });

  test("an external write inside an EXPANDED ignored dir appears with no keypress", async () => {
    // Stage 2's ignored channel end to end: watcher classifies the write as
    // ignored, the App's gate sees the dir expanded, and only the explorer
    // layer re-lists (never the full refresh batch).
    const repo = createFixtureRepo();
    seedIgnoredRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("ignore rules"); // git views loaded

    await harness.press("E");
    await harness.waitForText(".env"); // explorer's ignored layer in
    await harness.press("<");
    await harness.press("RETURN"); // expand dist/
    await harness.waitForText("inner.txt");

    repo.write("dist/fresh.txt", "fresh\n");
    await harness.waitForText("fresh.txt", 200); // watcher-driven, debounced
  });

  test("the settings row hides the ignored layer live", async () => {
    const repo = createFixtureRepo();
    seedIgnoredRepo(repo);
    harness = await launchApp(repo, { width: 170 });
    await harness.press("E");
    await harness.waitForText(".env");

    await harness.press(";");
    await harness.waitForText("Settings");
    await harness.press("TAB");
    await gotoOption(harness, "Ignored files");
    await harness.press("l"); // on → off
    await harness.press("ESCAPE");
    await harness.waitForGone("Settings");
    await harness.waitForGone(".env");
    // The ROW form ("▸  dist/") — the main-pane title may briefly hold the
    // previously selected dir's name while content re-derives.
    expect(harness.screen()).not.toContain("▸  dist/");
  });

  test("l on an expanded dir with nothing under it yet does NOT step onto its sibling", async () => {
    // The depth guard in explorer.expand. An EMPTY ignored dir is the only
    // deterministic way to hold that state: git lists it (--directory), the
    // lazy read returns nothing, and it stays childless forever — whereas a
    // dir whose children are merely still loading closes the window on its own.
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write(".gitignore", "empty/\n");
    repo.git("add .gitignore");
    repo.git('commit -qm "ignore rules"');
    fs.mkdirSync(path.join(repo.root, "empty"), { recursive: true });
    harness = await launchApp(repo, { width: 170 });
    await harness.press("E");
    await harness.waitForText("▸  empty/"); // grafted, collapsed, contents unread

    await harness.press("<"); // dirs sort first, so this IS empty/
    await harness.press("l"); // expands it — to nothing
    await harness.waitForText("▾  empty/");
    await harness.press("l"); // must NOT descend: the next row is a SIBLING
    // Proof by the cursor: h from empty/ folds empty/. Had l stepped onto the
    // sibling, h would have walked out from there and left empty/ open.
    await harness.press("h");
    await harness.waitForText("▸  empty/");
  });
});

describe("explorer row windowing (scale pass stage 2)", () => {
  // 300 root files: far past the mounted window (viewport + 2×40 overscan at
  // the harness's ~30-row viewport), so end-jump, click-through-spacer, and
  // filter all cross window boundaries. Numbered content ties each row to a
  // main-pane render the frame can assert on.
  const seedBulkRepo = (repo: ReturnType<typeof createFixtureRepo>) => {
    seedBasicRepo(repo);
    for (let index = 0; index < 300; index += 1) {
      const id = String(index).padStart(3, "0");
      repo.write(`f${id}.txt`, `bulk content ${id}\n`);
    }
    repo.git("add -A");
    repo.git('commit -qm "bulk files"');
  };

  test("end-jump paints in the same render; clicks land through the spacer", async () => {
    const repo = createFixtureRepo();
    seedBulkRepo(repo);
    harness = await launchApp(repo);
    await harness.press("E");
    await harness.waitForText("f000.txt");

    // `>` = list.last: the cursor slice mounts the tail while the viewport
    // mirror still points at the top — the destination must be visible.
    // (Locale sort puts README.md last, after the f-block; step up onto it.)
    await harness.press(">");
    await harness.waitForText("f299.txt");
    await harness.press("k");
    await harness.waitForText("bulk content 299"); // main pane follows
    expect(harness.screen()).not.toContain("f000.txt");

    // Mouse geometry through a ~250-row top spacer: rows must sit at the
    // exact y the scrollbox scrolled to, or this clicks the wrong item.
    await harness.clickText("f290.txt");
    await harness.waitForText("bulk content 290");

    // Back to the top: the tail unmounts, the head remounts. Row 0 is the
    // src/ dir (dirs sort first); one j lands on f000.
    await harness.press("<");
    await harness.waitForText("f000.txt");
    await harness.press("j");
    await harness.waitForText("bulk content 000");
    expect(harness.screen()).not.toContain("f299.txt");
  });

  test("wheel scroll moves the window; filter narrows to a fully-mounted list", async () => {
    // Engine off: this test pins WINDOWING geometry against the substring
    // filter's exact row set — fuzzy hits (f029 matches "f29") would blur it.
    process.env["STAGE_NO_FFF"] = "1";
    const repo = createFixtureRepo();
    seedBulkRepo(repo);
    harness = await launchApp(repo);
    await harness.press("E");
    await harness.waitForText("f000.txt");

    // Wheel over the list: scrollTop moves without the selection, the
    // viewport mirror follows (16ms coalesce), and the window slides —
    // waitForText's render polling absorbs the deferral.
    const cell = harness.locateText("f000.txt");
    for (let step = 0; step < 20; step += 1) {
      await harness.scroll(cell.x, cell.y, "down");
    }
    await harness.waitForGone("f000.txt");

    // Filter with a DEEP cursor (the review-caught shrink case): selection
    // parked at the bottom, then the list narrows 300→10 under it. The
    // clamped cursor slice must mount the short list — unclamped, both
    // windows collapse empty and the panel would strand as one dead spacer.
    await harness.press(">");
    await harness.waitForText("f299.txt");
    await harness.press("/");
    await harness.type("f29");
    await harness.waitForText("f290.txt");
    await harness.waitForText("f299.txt"); // all ten fit — no windowing left
    await harness.press("ESCAPE");
    await harness.press("ESCAPE");
    // Clearing restores the selection by identity — deep in the tail again.
    await harness.waitForText("f299.txt");
    expect(harness.screen()).not.toContain("f000.txt");
  });
});

describe("fff-served explorer filter (UX redesign stage A)", () => {
  afterEach(() => {
    delete process.env["STAGE_NO_FFF"];
  });

  test("/ in the explorer is whole-repo and typo-tolerant; selection previews", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("src/deep/watcher.ts", "const watcherContentMarker = 1;\n");
    repo.git("add -A");
    repo.git('commit -qm "add watcher"');
    harness = await launchApp(repo);
    await harness.waitForText("add watcher");

    await harness.press("E");
    await harness.waitForText("README.md");
    // The nested file lives under a COLLAPSED subtree — the old substring
    // filter could not see it; fff searches the whole index.
    expect(harness.screen()).not.toContain("watcher.ts");
    await harness.press("/");
    await harness.type("wathcer"); // typo — fff's whole point
    await harness.waitForText("src/deep/watcher.ts"); // flat row, full path
    // enter commits the filter; the main pane preview rebuilds on commit
    // (live-typing previews are deliberately gated — a git spawn per
    // keystroke is jank; pre-existing filter contract).
    await harness.press("RETURN");
    await harness.waitForText("src/deep/watcher.ts");
    await harness.waitForText("watcherContentMarker");
    // esc clears back to the tree.
    await harness.press("ESCAPE");
    await harness.waitForGone("src/deep/watcher.ts");
    await harness.waitForText("README.md");
  });

  test("an fff hit keeps its status decoration; force-added-in-ignored survives", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    // Force-added tracked file inside a gitignored dir: invisible to fff's
    // walker (skips ignored dirs, no index-awareness) — the substring floor
    // must keep it in the filter (review-caught MED).
    repo.write(".gitignore", "build/\n");
    repo.write("build/keeper.txt", "kept artifact\n");
    repo.git("add -f build/keeper.txt");
    repo.git("add .gitignore");
    repo.git('commit -qm "keeper"');
    repo.write("src/app.ts", "const changed = 1;\n"); // unstaged modify
    harness = await launchApp(repo);
    await harness.waitForText("1 changed");

    await harness.press("E");
    await harness.waitForText("README.md");
    await harness.press("/");
    await harness.type("app");
    await harness.waitForText("src/app.ts");
    // The modified badge rides the entry into the filtered flat row
    // (".M path" — match the ROW, not the main-pane title that also
    // carries the path).
    expect(harness.screen()).toMatch(/\.M\s+src\/app\.ts/);
    await harness.press("ESCAPE");
    await harness.press("ESCAPE");
    // The kept-filter trap (recorded hazard): wait for the TREE to restore
    // before the next query, or it appends to the kept one.
    await harness.waitForText("▸  src/");
    await harness.press("/");
    await harness.type("keeper");
    await harness.waitForText("build/keeper.txt"); // the substring floor
  });

  test("degrade (STAGE_NO_FFF): filter falls back to substring over loaded rows", async () => {
    process.env["STAGE_NO_FFF"] = "1";
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("E");
    await harness.waitForText("README.md");
    await harness.press("/");
    // Substring over the flat listing still works (collapsed tracked files
    // included — that was always true)…
    await harness.type("app");
    await harness.waitForText("src/app.ts");
    // …but TYPO tolerance is what degrades: no fuzzy without the engine.
    await harness.type("q"); // "appq"
    await harness.waitForText("no matches");
    await harness.press("ESCAPE");
    await harness.press("ESCAPE");
    await harness.waitForText("README.md");
  });
});

describe("fff-served files filter (UX redesign stage B)", () => {
  test("typo-tolerant over changed files; DELETED files survive via the floor", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("src/deep/watcher.ts", "w\n");
    repo.git("add -A");
    repo.git('commit -qm "watcher"');
    repo.write("src/deep/watcher.ts", "changed\n"); // modified → in the panel
    repo.git("rm -q README.md"); // deleted → in the panel, NOT on disk
    harness = await launchApp(repo);
    await harness.waitForText("1 changed");

    await harness.press("2");
    await harness.press("/");
    await harness.type("wathcer"); // typo — fff ranks it in
    await harness.waitForText("src/deep/watcher.ts");
    await harness.press("ESCAPE");
    await harness.press("ESCAPE");
    await harness.waitForGone("/wathcer"); // the CHIP is gone, not just rows
    await harness.press("/");
    // fff cannot see a deleted file (it is not on disk) — the substring
    // floor over the PANEL's porcelain entries keeps it findable.
    await harness.type("READmalformed".slice(0, 4)); // "READ"
    await harness.waitForText("README.md");
    // The row keeps its git-semantic decoration (staged delete = "D.").
    expect(harness.screen()).toMatch(/D\.\s+README\.md/);
  });

  test("a rename's two halves are both findable (A by fuzzy, D by the floor)", async () => {
    // status runs --no-renames: a git mv is an A entry (new path, on disk —
    // fff sees it) plus a D entry (gone from disk — only the floor can).
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.git("mv README.md MANUAL.md");
    harness = await launchApp(repo);
    await harness.waitForText("staged");

    await harness.press("2");
    await harness.press("/");
    await harness.type("MAUNAL"); // typo'd NEW name — fff fuzzy
    await harness.waitForText("MANUAL.md");
    await harness.press("ESCAPE");
    await harness.press("ESCAPE");
    await harness.waitForGone("/MAUNAL");
    await harness.press("/");
    await harness.type("README"); // OLD name: deleted, substring floor
    await harness.waitForText("README.md");
  });
});

describe("search panel (UX redesign stage C)", () => {
  afterEach(() => {
    delete process.env["STAGE_NO_FFF"];
  });

  test("F greps; hits preview AT the line; results persist across panels", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    // The needle sits DEEP in a long file: the preview must scroll to it —
    // top-of-file would not show the marker or its neighbor lines.
    const deep = Array.from({ length: 80 }, (_, i) => `filler line ${i}`);
    deep[60] = "the grepNeedle sits here";
    deep[61] = "neighborBelowMarker";
    repo.write("docs/long.md", deep.join("\n") + "\n");
    repo.git("add -A");
    repo.git('commit -qm "long doc"');
    harness = await launchApp(repo);
    await harness.waitForText("long doc");

    await harness.press("g", { ctrl: true });
    await harness.waitForText("esc clear"); // the query input, not the strip's own "Search"
    await harness.type("grepNeedle");
    await harness.press("RETURN"); // commit the query (the filter idiom)
    await harness.waitForText("docs/long.md:61");
    // Preview at the line: the match AND its next line are on screen — the
    // view scrolled to ~line 61 of an 80-line file.
    await harness.waitForText("the grepNeedle sits here");
    await harness.waitForText("neighborBelowMarker");
    expect(harness.screen()).not.toContain("filler line 0"); // not at top

    // Results persist: jump to a git panel; ctrl+g is the way back (the
    // search window has no jump digit) and re-entry keeps hits NAVIGABLE.
    await harness.press("1");
    await harness.waitForGone("docs/long.md:61");
    await harness.press("g", { ctrl: true });
    await harness.waitForText("docs/long.md:61"); // same hits, no retype
    await harness.waitForText("enter focus diff"); // list footer = navigable
  });

  test("a long hit location clips from the LEFT, keeping the line number", async () => {
    // The location's identity is its TAIL — a right-clip deletes the line
    // number, which is the whole point of the row. Repo-RELATIVE paths, so the
    // width that forces truncation does not depend on the host's tmpdir (the
    // trap that let an identical regression pass on CI once already).
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("deeply/nested/directories/that/go/on/forever/Component.tsx", "clipNeedle here\n");
    repo.git("add -A");
    repo.git('commit -qm "deep file"');
    harness = await launchApp(repo);
    await harness.waitForText("deep file");

    await harness.press("g", { ctrl: true });
    await harness.waitForText("esc clear"); // the query input, not the strip's own "Search"
    await harness.type("clipNeedle");
    await harness.press("RETURN");
    // Sync on the HIT itself. "…" is not a hit signal — `loading…` in the
    // neighbouring pane carries one, so waiting on it raced fff and read the
    // frame while the panel still said "no matches".
    await harness.waitForText(".tsx:1"); // the tail — filename AND line — survived

    // The PANEL, not the whole frame: the main pane's header shows this file's
    // full path by design, so a frame-wide "not.toContain" fails whenever that
    // header has painted — which under load it usually has.
    const panel = sidebarOf(harness.screen());
    expect(panel).toMatch(/…\S*\.tsx:1/); // the cut marker sits before that tail
    expect(panel).not.toContain("deeply/nested"); // the head was dropped, not the tail
  });

  test("j/k re-previews each hit's line; enter focuses main; esc returns", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write(
      "a.txt",
      Array.from({ length: 40 }, (_, i) => (i === 30 ? "twinNeedle aAnchor" : `a pad ${i}`)).join(
        "\n",
      ) + "\n",
    );
    repo.write(
      "b.txt",
      Array.from({ length: 40 }, (_, i) => (i === 5 ? "twinNeedle bAnchor" : `b pad ${i}`)).join(
        "\n",
      ) + "\n",
    );
    repo.git("add -A");
    repo.git('commit -qm "twins"');
    harness = await launchApp(repo);
    await harness.waitForText("twins");

    await harness.press("g", { ctrl: true });
    await harness.waitForText("esc clear"); // the query input, not the strip's own "Search"
    await harness.type("twinNeedle");
    await harness.press("RETURN");
    await harness.waitForText("a.txt:31");
    await harness.waitForText("b.txt:6");
    // Hit 1 previews a.txt at line 31 (deep — top not visible).
    await harness.waitForText("aAnchor");
    expect(harness.screen()).not.toContain("a pad 0");
    // j → the OTHER file's hit previews at ITS line.
    await harness.press("j");
    await harness.waitForText("bAnchor");
    await harness.waitForText("b pad 0"); // line 6 of 40: top IS visible
    // enter focuses the main pane; esc returns to the search panel with the
    // sidebar preserved (contentSource keeps the group).
    await harness.press("RETURN");
    await harness.waitForText("j/k scroll"); // main-focused footer
    await harness.press("ESCAPE");
    await harness.waitForText("enter focus diff"); // back on the hit list
    await harness.waitForText("b.txt:6");
  });

  test("live typing debounces to the FINAL query: a burst narrows the hits", async () => {
    // searchGrep is a synchronous FFI call; it now runs from a debounced effect
    // (never during render). This pins the LEADING-EDGE contract: each settled
    // query re-derives, and a stale query's hits never linger. It does NOT
    // drive the trailing branch — the harness types synchronously (one batched
    // effect run per type()), so a burst-timing regression needs manual
    // verification or a paced-input harness.
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("alpha.txt", "zebraToken here\n");
    repo.write("bravo.txt", "zebraTokenTail here\n");
    repo.git("add -A");
    repo.git('commit -qm "two tokens"');
    harness = await launchApp(repo);
    await harness.waitForText("two tokens");

    await harness.press("g", { ctrl: true });
    await harness.waitForText("esc clear"); // the query input, not the strip's own "Search"
    // The shared prefix matches BOTH files (plain substring).
    await harness.type("zebraToken");
    await harness.waitForText("alpha.txt:1");
    await harness.waitForText("bravo.txt:1");
    // Extend the SAME query live — the longer needle matches only bravo. The
    // debounced effect re-derives against the final query and alpha falls away.
    await harness.type("Tail");
    await harness.waitForText("bravo.txt:1");
    await harness.waitForGone("alpha.txt:1");
  });

  test("zero hits honest; degrade names the engine; esc backs out", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("g", { ctrl: true });
    await harness.waitForText("esc clear"); // the query input, not the strip's own "Search"
    await harness.type("nothinghere");
    await harness.press("RETURN");
    await harness.waitForText("no matches");
    await harness.waitForText("enter focus diff"); // list footer = input closed
    await harness.press("ESCAPE"); // clears the query
    await harness.waitForGone("/nothinghere");
    await harness.press("1");
    await harness.waitForText("working tree clean"); // back among git panels

    process.env["STAGE_NO_FFF"] = "1";
    await harness.press("g", { ctrl: true });
    await harness.waitForText("esc clear"); // the query input, not the strip's own "Search"
    await harness.type("anything");
    await harness.press("RETURN");
    await harness.waitForText("grep needs fff");
  });
});
