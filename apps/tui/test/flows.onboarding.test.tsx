/**
 * The first-run lazygit import OFFER — the one flow that can rewrite a user's
 * whole keymap, so nothing here may happen without an answer.
 *
 * Like flows.recentRepos, these claim their OWN XDG_CONFIG_HOME: a lazygit
 * config is written into it before boot, and stage's config.json + state.json
 * are inspected afterwards, so the real ~/.config is never read or touched.
 *
 * Assertions are behavioural — the file on disk, the key actually working —
 * never a footer hint, which any notice overwrites.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { configPath, flushConfigWrites } from "../src/core/config";
import { flushStateWrites, readState, saveState, statePath } from "../src/core/state";
import { pendingLazygitImport } from "../src/importLazygit";
import { pendingWelcome, resetOnboardingSession } from "../src/onboarding";
import { VERSION } from "../src/version";
import { setKeyOverrides } from "../src/ui/keys";
import {
  claimTempConfigHome,
  createFixtureRepo,
  launchApp,
  seedBasicRepo,
  seedCommit,
  type AppHarness,
} from "./harness";

let harness: AppHarness | null = null;
let restoreConfigHome: () => void = () => {};

beforeEach(() => {
  restoreConfigHome = claimTempConfigHome("stage-onboard-");
});

afterEach(async () => {
  await harness?.dispose();
  harness = null;
  await flushConfigWrites();
  await flushStateWrites();
  restoreConfigHome();
  setKeyOverrides({});
  // The session flag outlives a harness teardown, and the next test's first
  // launch would silently skip the modal it means to assert on.
  resetOnboardingSession();
});

/** A lazygit config inside the claimed config home, returned as the path the
 *  offer carries — every fixture value below is a CHANGE from lazygit's own
 *  default, which is what makes it translate at all. */
function writeLazygitConfig(yaml: string): string {
  const file = path.join(process.env["XDG_CONFIG_HOME"]!, "lazygit", "config.yml");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, yaml);
  return file;
}

const savedKeys = (): Record<string, string> =>
  fs.existsSync(configPath())
    ? (JSON.parse(fs.readFileSync(configPath(), "utf8")).keybinding ?? {})
    : {};

describe("first-run lazygit import offer", () => {
  test("declining writes nothing, and the question is not asked twice", async () => {
    const source = writeLazygitConfig(`keybinding:
  universal:
    quitWithoutChangingDirectory: X
`);
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo, { lazygitConfig: source });
    await harness.waitForText("lazygit config: ");

    await harness.type("s");
    await harness.waitForText("skipped the lazygit import");
    await flushConfigWrites();
    await flushStateWrites();

    // Nothing written but the answer itself.
    expect(fs.existsSync(configPath())).toBe(false);
    expect((await readState()).onboarded).toBe(true);
    // …and the answer is what a later launch reads: with it recorded, the boot
    // decision returns nothing to offer even though the lazygit config is still
    // sitting there.
    expect(await pendingLazygitImport({ source })).toBeNull();
  });

  test("esc is an answer too — dismissing does not re-ask on the next launch", async () => {
    const source = writeLazygitConfig(`keybinding:
  universal:
    quitWithoutChangingDirectory: X
`);
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo, { lazygitConfig: source });
    await harness.waitForText("lazygit config: ");

    await harness.press("ESCAPE");
    await harness.waitForText("skipped the lazygit import");
    await flushStateWrites();

    expect(fs.existsSync(configPath())).toBe(false);
    expect((await readState()).onboarded).toBe(true);
  });

  test("accepting imports their keys and applies them without a restart", async () => {
    // universal.new is n by default; moving it to N is a change worth carrying,
    // and stage's commits.newBranch sits on the same field.
    const source = writeLazygitConfig(`keybinding:
  universal:
    new: N
gui:
  showFileTree: false
`);
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    seedCommit(repo, "second.txt", "second", "second commit");
    harness = await launchApp(repo, { lazygitConfig: source });
    await harness.waitForText("lazygit config: ");

    await harness.type("i");
    await harness.waitForText("imported");
    await flushConfigWrites();
    await flushStateWrites();

    // The file holds their key, on every stage row that lazygit field means…
    const keys = savedKeys();
    expect(keys["commits.newBranch"]).toBe("N");
    expect(keys["tags.new"]).toBe("N");
    // …except branches.new, where N is already branches.moveToNewBranch: that
    // row keeps n rather than being buried. lazygit would shadow it silently;
    // stage refuses the one row and reports it.
    expect(keys["branches.new"]).toBeUndefined();
    expect((await readState()).onboarded).toBe(true);

    // Applied live: N in the commits panel now opens the new-branch prompt.
    // This comes BEFORE any setKeyOverrides call of our own — applying the map
    // here ourselves would make the app's own apply untestable, and did: the
    // check below used to sit above this block and the assertions passed with
    // the live apply deleted.
    await harness.type("4"); // the commits panel's jump badge
    await harness.type("N");
    await harness.waitForText("New branch off");
    await harness.press("ESCAPE");
    await harness.waitForGone("New branch off");

    // And n — the key it moved off — is dead. Proved by the key AFTER it
    // arriving: had n opened the prompt, `?` would have been typed into that
    // input and no help modal could appear.
    await harness.type("n");
    await harness.type("?");
    // The FIRST section, not a later one: sections scroll below the fold as the
    // global list grows, and "Panels (shared)" fell off when it did.
    await harness.waitForText("stage — keyboard reference");
    expect(harness.screen()).toContain("Global");

    // Finally: a refusing keymap must never be written — the same check boot
    // runs on the file.
    expect(setKeyOverrides(keys)).toEqual([]);
  });

  test("accepting a config that changed nothing says so, and writes nothing", async () => {
    // Every value here IS lazygit's default, which is the common case for a
    // config someone only used to set a theme.
    const source = writeLazygitConfig(`keybinding:
  universal:
    quit: q
  files:
    commitChanges: c
`);
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo, { lazygitConfig: source });
    await harness.waitForText("lazygit config: ");

    await harness.type("i");
    await harness.waitForText("nothing to import");
    await flushConfigWrites();
    await flushStateWrites();

    expect(fs.existsSync(configPath())).toBe(false);
    expect((await readState()).onboarded).toBe(true);
  });

  test("what could not be translated is reported, not guessed at", async () => {
    const source = writeLazygitConfig(`keybinding:
  commits:
    viewBisectOptions: B
gui:
  theme:
    activeBorderColor:
      - green
`);
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo, { lazygitConfig: source });
    await harness.waitForText("lazygit config: ");

    await harness.type("i");
    await harness.waitForText("left alone");
    await flushConfigWrites();

    // Neither is expressible, so nothing lands — the notice counts them as left
    // alone rather than the file carrying a guess.
    expect(savedKeys()["commits.newBranch"]).toBeUndefined();
    expect(fs.existsSync(configPath())).toBe(false);
  });
});

describe("the first-run decision", () => {
  test("no lazygit config: settled silently, nothing to ask", async () => {
    const absent = path.join(process.env["XDG_CONFIG_HOME"]!, "lazygit", "config.yml");
    expect(await pendingLazygitImport({ source: absent })).toBeNull();
    await flushStateWrites();
    expect((await readState()).onboarded).toBe(true);
  });

  test("a stage config already on disk is never overwritten by an offer", async () => {
    const source = writeLazygitConfig(`keybinding:
  universal:
    new: N
`);
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    fs.writeFileSync(configPath(), JSON.stringify({ gui: { theme: "nord" } }));

    expect(await pendingLazygitImport({ source })).toBeNull();
    await flushStateWrites();
    expect((await readState()).onboarded).toBe(true);
    // The offer would have been made if we only looked for the lazygit file.
    expect(fs.existsSync(source)).toBe(true);
    expect(JSON.parse(fs.readFileSync(configPath(), "utf8"))).toEqual({ gui: { theme: "nord" } });
  });

  test("a config to offer is returned, and onboarding stays UNanswered until asked", async () => {
    const source = writeLazygitConfig(`keybinding:
  universal:
    new: N
`);
    expect(await pendingLazygitImport({ source })).toBe(source);
    await flushStateWrites();
    // Crucially not marked: a user who quits before answering gets asked again,
    // rather than losing the offer to a launch they never saw.
    expect(fs.existsSync(statePath()) ? (await readState()).onboarded : undefined).toBeUndefined();
    await saveState({ onboarded: true });
    await flushStateWrites();
    expect(await pendingLazygitImport({ source })).toBeNull();
  });
});

describe("first-run welcome", () => {
  test("it names the panels and the keys that reach everything else", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo, { welcome: true });
    const frame = await harness.waitForText("welcome to stage");

    // Literal, NOT a loop over the same array the modal renders from: that
    // asserts the module equals itself, and a deleted row would delete its own
    // assertion. These are the promises the modal makes to a new user.
    expect(frame).toContain("status · files · branches · commits · stash");
    expect(frame).toContain("explorer — the whole tree, not just diffs");
    expect(frame).toContain("grep the repository");
    expect(frame).toContain("settings — themes, layout, keybindings");
    expect(frame).toContain("every key, for wherever you are");
  });

  test("the keys shown are the LIVE ones, so an override cannot make it lie", async () => {
    // A user who moved settings off `;` must not be told to press `;`.
    setKeyOverrides({ "global.settings": "<c-o>" });
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo, { welcome: true });
    const frame = await harness.waitForText("welcome to stage");

    const settingsRow = frame.split("\n").find((line) => line.includes("settings — themes"));
    expect(settingsRow).toBeDefined();
    expect(settingsRow).toContain("ctrl+o");
    expect(settingsRow).not.toContain(";");
  });

  test("any key dismisses it, and the next launch does not ask again", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo, { welcome: true });
    await harness.waitForText("welcome to stage");

    // Not esc, not enter: the modal says ANY key, and `j` is what a user who
    // wants the app rather than the notice actually presses.
    await harness.press("j");
    await harness.waitForGone("welcome to stage");
    await flushStateWrites();

    expect((await readState()).welcomeVersion).toBe(VERSION);
    expect(await pendingWelcome()).toBe(false);
  });

  test("a backdrop click dismisses it exactly as a key does — recorded, and handed over", async () => {
    // The mouse path used to run the shell's bare closeModal, which recorded
    // nothing and dropped the offer behind it: a mouse user would have been
    // re-welcomed on every launch, forever.
    const source = writeLazygitConfig(`keybinding:
  universal:
    quitWithoutChangingDirectory: X
`);
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo, { welcome: true, lazygitConfig: source });
    await harness.waitForText("welcome to stage");

    // Top-left: outside the centered 60-wide frame, so this lands on the backdrop.
    await harness.click(1, 1);
    await harness.waitForText("lazygit config: ");
    await flushStateWrites();

    expect((await readState()).welcomeVersion).toBe(VERSION);
  });

  test("the welcome comes FIRST, then the lazygit offer — both on one launch", async () => {
    const source = writeLazygitConfig(`keybinding:
  universal:
    quitWithoutChangingDirectory: X
`);
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    harness = await launchApp(repo, { welcome: true, lazygitConfig: source });

    // The welcome owns the screen while the import offer waits behind it.
    const first = await harness.waitForText("welcome to stage");
    expect(first).not.toContain("lazygit config: ");

    await harness.press("j");
    // Dismissing hands over rather than dropping the offer on the floor.
    await harness.waitForText("lazygit config: ");
    await harness.type("s");
    await harness.waitForText("skipped the lazygit import");
    await flushStateWrites();

    // Both questions answered, each by its own state key.
    const state = await readState();
    expect(state.welcomeVersion).toBe(VERSION);
    expect(state.onboarded).toBe(true);
  });
});

describe("pendingWelcome", () => {
  test("absent asks, this version does not, and BEHIND does not either", async () => {
    // Absent: a new user, and the only case that shows the welcome.
    expect(await pendingWelcome()).toBe(true);

    await saveState({ welcomeVersion: VERSION });
    await flushStateWrites();
    expect(await pendingWelcome()).toBe(false);

    // Behind is the whole reason this is a version and not a flag: the user has
    // been welcomed under an older stage, so what they are owed is a changelog
    // — never this modal again. Guards the branch a "what's new" beat lands on.
    await saveState({ welcomeVersion: "0.0.1" });
    await flushStateWrites();
    expect(await pendingWelcome()).toBe(false);
  });

  test("a malformed version reads as never-welcomed rather than crashing", async () => {
    // Hand-edited, or written by a build that spelled it differently: readState
    // drops anything that is not a non-empty string, and asking again is the
    // safe direction to fail.
    fs.mkdirSync(path.dirname(statePath()), { recursive: true });
    for (const bad of [
      '{"welcomeVersion":3}',
      '{"welcomeVersion":null}',
      '{"welcomeVersion":""}',
    ]) {
      fs.writeFileSync(statePath(), bad);
      expect(await pendingWelcome()).toBe(true);
    }
  });
});
