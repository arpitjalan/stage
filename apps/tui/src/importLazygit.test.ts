/**
 * The importer against REAL lazygit configs (its own YAML, our real writer) — a
 * temp XDG home stands in for ~/.config, so nothing here touches the developer's
 * own lazygit or stage config.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { configPath, flushConfigWrites, loadConfig } from "./core/config";
import { importLazygitConfig } from "./importLazygit";
import { setKeyOverrides } from "./ui/keys";

let home: string;
let savedXdg: string | undefined;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "stage-import-"));
  savedXdg = process.env["XDG_CONFIG_HOME"];
  process.env["XDG_CONFIG_HOME"] = home;
});

afterEach(async () => {
  await flushConfigWrites();
  if (savedXdg === undefined) {
    delete process.env["XDG_CONFIG_HOME"];
  } else {
    process.env["XDG_CONFIG_HOME"] = savedXdg;
  }
  fs.rmSync(home, { recursive: true, force: true });
  setKeyOverrides({});
});

const lazygitConfig = () => path.join(home, "lazygit", "config.yml");

/** The fixture is passed EXPLICITLY: `lazygit --print-config-dir` answers
 *  ~/Library/Application Support/lazygit on macOS and ignores XDG_CONFIG_HOME,
 *  so a test that only set the env would read the developer's real config. */
function writeLazygitConfig(yaml: string): void {
  fs.mkdirSync(path.dirname(lazygitConfig()), { recursive: true });
  fs.writeFileSync(lazygitConfig(), yaml);
}

const saved = () => JSON.parse(fs.readFileSync(configPath(), "utf8"));

test("a changed key lands on every stage row it means, keeping their other keys", async () => {
  writeLazygitConfig(`keybinding:
  universal:
    return: <c-g>
`);
  const report = await importLazygitConfig({ source: lazygitConfig() });
  await flushConfigWrites();

  // universal.return reaches fifteen rows, and the ones carrying h/← keep them:
  // writing the whole row from one lazygit field is the bug `spec` prevents.
  const keys = saved().keybinding;
  expect(keys["main.back"]).toBe("<c-g>,h,<left>");
  expect(keys["filter.clear"]).toBe("<c-g>"); // its only key WAS esc
  // No repeats: the kept keys come from a union across contexts, and a row
  // living in many of them (global.quit is in twelve) repeated ctrl+c once per
  // context before this was deduped.
  for (const value of Object.values(keys) as string[]) {
    const atoms = value.split(",");
    expect(new Set(atoms).size).toBe(atoms.length);
  }
  expect(report.imported.length).toBeGreaterThan(10);
  // …and it actually applies.
  expect(setKeyOverrides(keys)).toEqual([]);
});

test("only what they CHANGED is translated", async () => {
  // Every value here is lazygit's own default, so nothing should be written.
  writeLazygitConfig(`keybinding:
  universal:
    quit: q
    nextItem: <down>
  files:
    commitChanges: c
`);
  const report = await importLazygitConfig({ source: lazygitConfig() });
  await flushConfigWrites();

  expect(report.imported).toEqual([]);
  expect(fs.existsSync(configPath())).toBe(false);
});

test("a path with no stage counterpart is reported, not guessed", async () => {
  writeLazygitConfig(`keybinding:
  universal:
    cyclePagers: P
  commits:
    viewBisectOptions: B
`);
  const report = await importLazygitConfig({ source: lazygitConfig() });

  expect(report.imported).toEqual([]);
  expect(report.skipped.join("\n")).toContain("no pager concept");
  expect(report.skipped.join("\n")).toContain("bisect");
});

test("a key is respelled when stage has a spelling, reported when it does not", async () => {
  // All three are CHANGES (their defaults are d, j and s), which is what makes
  // them translated at all — an unchanged path never reaches the rewriter.
  writeLazygitConfig(`keybinding:
  universal:
    remove: <backtab>
    nextItem-alt: ","
  commits:
    squashDown: <c-j>
`);
  const report = await importLazygitConfig({ source: lazygitConfig() });
  await flushConfigWrites();

  const keys = saved().keybinding;
  // <backtab> is a respelling of the same key, applied to all nine rows
  // universal.remove reaches.
  expect(keys["files.discard"]).toBe("<s-tab>");
  expect(keys["branches.delete"]).toBe("<s-tab>");
  // A comma respells too — but on list.down it would bury list.pageUp (`,`), so
  // the collision check drops that one and says so. Two mechanisms in one line.
  expect(keys["list.down"]).toBeUndefined();
  expect(report.skipped.join("\n")).toContain("list.pageUp");
  // ctrl+j is not expressible, and must NOT be substituted: alt+↓ is a different
  // key, right only for moveDownCommit because stage's row pairs them there.
  expect(report.skipped.join("\n")).toContain("<c-j>");
  expect(keys["commits.squash"]).toBeUndefined();
  expect(setKeyOverrides(keys)).toEqual([]);
});

test("a translation that would disable a binding is dropped, not written", async () => {
  // `;` is stage's settings modal, so putting commit there would bury it.
  writeLazygitConfig(`keybinding:
  files:
    commitChanges: ";"
`);
  const report = await importLazygitConfig({ source: lazygitConfig() });
  await flushConfigWrites();

  expect(report.skipped.join("\n")).toContain("unreachable");
  expect(report.imported.join("\n")).not.toContain("global.commit");
  // The file must never hold a keymap the next launch would refuse.
  const keys = fs.existsSync(configPath()) ? (saved().keybinding ?? {}) : {};
  expect(setKeyOverrides(keys)).toEqual([]);
});

test("matching settings copy over; mismatched ones keep stage's default", async () => {
  writeLazygitConfig(`gui:
  scrollHeight: 4
  showFileTree: false
  sidePanelWidth: 0.4
  splitDiff: always
  wrapLinesInStagingView: false
  theme:
    activeBorderColor:
      - green
      - bold
  log:
    showGraph: never
git:
  diffContextSize: 6
refresher:
  fetchInterval: 120
confirmOnQuit: true
`);
  const report = await importLazygitConfig({ source: lazygitConfig() });
  await flushConfigWrites();

  const config = await loadConfig();
  expect(config.scrollSpeed).toBe(4);
  expect(config.fileTree).toBe(false);
  expect(config.sidebarWidth).toBe(0.4);
  expect(config.diffContext).toBe(6);
  expect(config.autoFetchInterval).toBe(120);
  expect(config.confirmOnQuit).toBe(true);
  // The four that cannot translate faithfully are absent from the file, so
  // stage's own defaults stand — and each says why.
  expect(config.diffLayout).toBeUndefined();
  expect(config.wrap).toBeUndefined();
  expect(config.commitGraph).toBeUndefined();
  expect(config.theme).toBeUndefined();
  const why = report.skipped.join("\n");
  expect(why).toContain("gui.splitDiff");
  expect(why).toContain("gui.wrapLinesInStagingView");
  expect(why).toContain("gui.log.showGraph");
  expect(why).toContain("gui.theme");
});

test("no lazygit config is not an error", async () => {
  const report = await importLazygitConfig({ source: lazygitConfig() });
  expect(report.source).toBeNull();
  expect(report.imported).toEqual([]);
  expect(fs.existsSync(configPath())).toBe(false);
});

test("a malformed lazygit config is reported, and writes nothing", async () => {
  writeLazygitConfig("keybinding:\n  universal:\n    quit: [unclosed\n");
  const report = await importLazygitConfig({ source: lazygitConfig() });
  expect(report.imported).toEqual([]);
  expect(report.skipped.join("\n")).toMatch(/YAML|parse/i);
  expect(fs.existsSync(configPath())).toBe(false);
});
