/**
 * TUI flow tests: the Submodules tab (files slot's third tab), its verbs, and
 * the repo-stack enter/pop. Real keys in, real frames + git out (the shared
 * harness contract).
 *
 * File-protocol submodule clones refuse unless protocol.file.allow=always.
 * The fixture's own git (execSync) gets it via an inline `-c`; the APP's
 * mutation spawns (Bun.spawn) read the live process.env triple set below —
 * bun's execSync does not reflect a runtime process.env mutation, Bun.spawn
 * does.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFixtureRepo, launchApp, seedBasicRepo, type AppHarness } from "./harness";

let harness: AppHarness | null = null;

afterEach(async () => {
  await harness?.dispose();
  harness = null;
  delete process.env["GIT_CONFIG_COUNT"];
  delete process.env["GIT_CONFIG_KEY_0"];
  delete process.env["GIT_CONFIG_VALUE_0"];
});

/** Let the app's own git spawns clone over file://. */
function allowFileProtocol() {
  process.env["GIT_CONFIG_COUNT"] = "1";
  process.env["GIT_CONFIG_KEY_0"] = "protocol.file.allow";
  process.env["GIT_CONFIG_VALUE_0"] = "always";
}

/** A throwaway submodule SOURCE repo with one distinctive commit; cleaned up
 *  with the fixture. */
function makeSource(repo: ReturnType<typeof createFixtureRepo>, subject: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stage-sub-src-"));
  const disposeRepo = repo.dispose;
  repo.dispose = () => {
    fs.rmSync(dir, { recursive: true, force: true });
    disposeRepo();
  };
  execSync("git init -q -b main && git config user.email t@t && git config user.name t", {
    cwd: dir,
    shell: "/bin/sh",
  });
  fs.writeFileSync(path.join(dir, "readme.txt"), "sub content\n");
  execSync(`git add -A && git commit -qm ${JSON.stringify(subject)}`, {
    cwd: dir,
    shell: "/bin/sh",
  });
  return dir;
}

/** Add `source` as a submodule at `subPath` and commit it in the superproject. */
function addSubmodule(repo: ReturnType<typeof createFixtureRepo>, source: string, subPath: string) {
  repo.git(`-c protocol.file.allow=always submodule add -- ${JSON.stringify(source)} ${subPath}`);
  repo.git("commit -qm add-submodule");
}

describe("submodules panel (files slot tab)", () => {
  test("] ] cycles to Submodules; the row renders, enter refuses uninitialized", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const source = makeSource(repo, "subwork");
    addSubmodule(repo, source, "vendor");
    repo.git("submodule deinit --force -- vendor"); // → uninitialized (− badge)
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("2");
    await harness.press("]");
    await harness.press("]");
    await harness.waitForText("Submodules");
    await harness.waitForText("vendor"); // the row itself (chrome paints first)

    // space on an uninitialized submodule refuses (a synchronous guard notice).
    await harness.press(" ");
    await harness.waitForText("not initialized — u to update");
  });

  test("u updates an uninitialized submodule; the main pane shows its log", async () => {
    allowFileProtocol();
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const source = makeSource(repo, "subwork");
    addSubmodule(repo, source, "vendor");
    repo.git("submodule deinit --force -- vendor");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("2");
    await harness.press("]");
    await harness.press("]");
    await harness.waitForText("vendor");

    await harness.press("u");
    // Assert real git state, not the (racy) notice: the working tree repopulates.
    await harness.waitForText("submodule: vendor", 200);
    await harness.waitForText("subwork", 200); // its log lands in the main pane
    expect(fs.existsSync(path.join(repo.root, "vendor/readme.txt"))).toBe(true);
    expect(repo.git("submodule status").trimStart().startsWith("-")).toBe(false);
  });

  test("d → keep-git-dir removes the section + gitlink, keeps .git/modules", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const source = makeSource(repo, "subwork");
    addSubmodule(repo, source, "vendor");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("2");
    await harness.press("]");
    await harness.press("]");
    await harness.waitForText("vendor");

    await harness.press("d");
    await harness.waitForText("Remove submodule vendor");
    await harness.press("RETURN"); // first item: keep git dir
    await harness.waitForText("is kept"); // the confirm message names what is kept
    await harness.press("y");
    await harness.waitForText("removed vendor");

    expect(repo.git("ls-files --stage").includes("160000")).toBe(false);
    // No submodule section survives (git rm leaves at most an empty .gitmodules).
    expect(repo.git("submodule status").trim()).toBe("");
    expect(fs.existsSync(path.join(repo.root, ".git/modules/vendor"))).toBe(true);
  });

  test("n adds a submodule through the chained url → name → path prompts", async () => {
    allowFileProtocol();
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const source = makeSource(repo, "subwork");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("2");
    await harness.press("]");
    await harness.press("]");
    await harness.waitForText("Submodules");

    await harness.press("n");
    await harness.waitForText("clone URL");
    await harness.type(source);
    await harness.press("RETURN");
    // Name is prefilled with the source basename (no inherited url text); path
    // with the name. Accept both suggestions.
    await harness.waitForText("Submodule name");
    await harness.press("RETURN");
    await harness.waitForText("Submodule path");
    await harness.press("RETURN");
    await harness.waitForText("added submodule", 200);
    expect(repo.git("submodule status")).toContain(path.basename(source));
  });

  test("e edits the submodule URL (.gitmodules is rewritten)", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const source = makeSource(repo, "subwork");
    addSubmodule(repo, source, "vendor");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("2");
    await harness.press("]");
    await harness.press("]");
    await harness.waitForText("vendor");

    await harness.press("e");
    await harness.waitForText("Edit URL for vendor");
    // The input is prefilled with the current URL; typing edits it in place.
    // Assert robustly against cursor position: the URL changed and carries the
    // suffix, and the sync copied it into the live config.
    await harness.type("-moved");
    await harness.press("RETURN");
    await harness.waitForText("updated url for vendor");
    const edited = repo.git("config --file .gitmodules --get submodule.vendor.url").trim();
    expect(edited).toContain("-moved");
    expect(edited).not.toBe(source);
    expect(repo.git("config --get submodule.vendor.url").trim()).toBe(edited);
  });

  test("b → update all (recursive) populates a deinitialized submodule", async () => {
    allowFileProtocol();
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const source = makeSource(repo, "subwork");
    addSubmodule(repo, source, "vendor");
    repo.git("submodule deinit --force -- vendor"); // → uninitialized
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("2");
    await harness.press("]");
    await harness.press("]");
    await harness.waitForText("vendor");

    await harness.press("b");
    await harness.waitForText("Bulk submodule actions");
    // index 0 init → 1 update → 2 update-recursive: two downs land on recursive.
    await harness.press("j");
    await harness.press("j");
    await harness.press("RETURN");
    // Assert real git state, not the racy notice: the working tree repopulates.
    await harness.waitForText("updated submodules", 200);
    expect(fs.existsSync(path.join(repo.root, "vendor/readme.txt"))).toBe(true);
    expect(repo.git("submodule status").trimStart().startsWith("-")).toBe(false);
  });

  test("b → deinit all is confirm-gated, then clears the working tree", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const source = makeSource(repo, "subwork");
    addSubmodule(repo, source, "vendor");
    expect(fs.existsSync(path.join(repo.root, "vendor/readme.txt"))).toBe(true);
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("2");
    await harness.press("]");
    await harness.press("]");
    await harness.waitForText("vendor");

    await harness.press("b");
    await harness.waitForText("Bulk submodule actions");
    // index 3 = deinit all (danger): three downs.
    await harness.press("j");
    await harness.press("j");
    await harness.press("j");
    await harness.press("RETURN");
    // The destructive verb never fires on the menu pick alone — a confirm gates it.
    await harness.waitForText("Deinit all submodules?");
    await harness.press("y");
    await harness.waitForText("deinitialized submodules", 200);
    // The working tree is cleared (git dir kept) — the − prefix returns.
    expect(repo.git("submodule status").trimStart().startsWith("-")).toBe(true);
  });

  test("space enters the submodule, esc pops back to the superproject", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const source = makeSource(repo, "subworkdistinct");
    addSubmodule(repo, source, "vendor");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("2");
    await harness.press("]");
    await harness.press("]");
    await harness.waitForText("vendor");

    // Descend: the App re-roots at the submodule repo (its own log now shows).
    // enter, not space — lazygit binds BOTH to this handler, and enter is the
    // one its docs advertise.
    await harness.press("RETURN");
    await harness.waitForText("entered submodule vendor");
    await harness.waitForText("subworkdistinct"); // the submodule's commit

    // A top-level esc pops back to the superproject (focus is on a list panel,
    // no filter/range/mode/diffing to consume esc first). The notice names the
    // PARENT (the fixture dir's basename), not the submodule left behind.
    await harness.press("ESCAPE");
    await harness.waitForText("returned to stage-tui-test-");
    await harness.waitForText("initial commit"); // the superproject's log is back
  });

  /** Build a custom patch off the SELECTED commit and leave it alive: picker →
   *  whole file in → esc back out (the flows.history recipe). The pane TITLE is
   *  the mode observable rather than the picker's footer hints — a descent
   *  notice owns the footer line here, and space outside the picker mode is the
   *  commits panel's checkout. */
  async function buildLivePatch(app: AppHarness) {
    await app.press("p", { ctrl: true });
    await app.waitForText("Custom patch @");
    await app.press(" ");
    await app.waitForText("●", 300);
    await app.press("ESCAPE");
    await app.waitForGone("Custom patch @");
    await app.waitForText("patch @"); // the commits-panel indicator: still building
  }

  // Both halves of the shared re-root prelude, on the two paths that used to
  // hand-roll it: the patch is in MEMORY only, and either remount would drop it.
  test("a live custom patch refuses the descent instead of dropping itself", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const source = makeSource(repo, "subworkdistinct");
    addSubmodule(repo, source, "vendor");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("4");
    await harness.press("j"); // off add-submodule, onto a commit with real files
    await buildLivePatch(harness);

    await harness.press("2");
    await harness.press("]");
    await harness.press("]");
    await harness.waitForText("vendor");
    const cwdBefore = process.cwd();
    await harness.press(" ");
    await harness.waitForText("custom patch active");
    await harness.waitForText("patch @"); // refused, still building
    expect(process.cwd()).toBe(cwdBefore); // no descent happened
  }, 60000);

  test("a live custom patch refuses the esc pop back out of a submodule", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const source = makeSource(repo, "subworkdistinct");
    addSubmodule(repo, source, "vendor");
    harness = await launchApp(repo);
    await harness.waitForText("initial commit");

    await harness.press("2");
    await harness.press("]");
    await harness.press("]");
    await harness.waitForText("vendor");
    await harness.press(" ");
    await harness.waitForText("entered submodule vendor");
    await harness.waitForText("subworkdistinct");

    // The patch belongs to the submodule session — popping would remount away.
    await harness.press("4");
    await buildLivePatch(harness);

    const cwdInside = process.cwd();
    await harness.press("ESCAPE");
    await harness.waitForText("custom patch active");
    expect(process.cwd()).toBe(cwdInside); // still in the submodule
    expect(harness.screen()).not.toContain("returned to");
  }, 60000);
});
