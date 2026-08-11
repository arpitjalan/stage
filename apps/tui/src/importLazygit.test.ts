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
import { compileCustomCommands } from "./ui/customCommands";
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
  expandFocusedSidePanel: true
  expandedSidePanelWeight: 8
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
  disableForcePushing: true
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
  expect(config.expandFocusedPanel).toBe(true);
  // lazygit validates nothing here, so an imported 8 is realistic; it lands at
  // stage's ceiling rather than falling back to a weight barely above none.
  expect(config.expandedPanelWeight).toBe(4);
  expect(config.diffContext).toBe(6);
  expect(config.autoFetchInterval).toBe(120);
  expect(config.disableForcePushing).toBe(true);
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

test("custom commands come over with their templates untouched", async () => {
  // The template is COPIED, not translated: stage speaks lazygit's surface, so a
  // second dialect would be a mapping table to keep in sync with both sides.
  writeLazygitConfig(`customCommands:
  - key: "<c-r>"
    context: "commits, subCommits"
    command: "hub browse -- 'commit/{{.SelectedCommit.Hash}}'"
    description: "open in the browser"
    loadingText: "opening…"
  - key: b
    context: localBranches
    command: "git branch --contains {{.SelectedLocalBranch.Name | quote}}"
    output: log
`);
  const report = await importLazygitConfig({ source: lazygitConfig() });
  await flushConfigWrites();

  const commands = saved().customCommands;
  expect(commands).toHaveLength(2);
  expect(commands[0]).toEqual({
    key: "<c-r>",
    context: "commits",
    command: "hub browse -- 'commit/{{.SelectedCommit.Hash}}'",
    description: "open in the browser",
  });
  // …and it compiles here, which is what "untouched" has to mean.
  expect(compileCustomCommands(commands).errors).toEqual([]);

  const why = report.skipped.join("\n");
  // A context stage has no custom-command home for is dropped from the expansion.
  expect(why).toContain('context "subCommits"');
  // Presentation-only fields are dropped rather than refusing the command.
  expect(why).toContain("loadingText");
  // 'log' output has no stage surface, but the command still runs identically.
  expect(commands[1].output).toBe("none");
  expect(why).toContain('output "log"');
  // Custom commands are matched BEFORE the table, so the user is told what their
  // key just covered.
  expect(why).toContain("shadows commits.resetPick");
});

test("a multi-context entry becomes one command per stage panel", async () => {
  writeLazygitConfig(`customCommands:
  - key: X
    context: "localBranches, remotes, tags"
    command: "git fetch --all"
`);
  await importLazygitConfig({ source: lazygitConfig() });
  await flushConfigWrites();

  // The key fires in all three in lazygit; one entry per context is how stage
  // says the same thing.
  expect(saved().customCommands.map((one: { context: string }) => one.context)).toEqual([
    "branches",
    "remotes",
    "tags",
  ]);
});

test("a command stage cannot run is reported WHOLE, never half-translated", async () => {
  // Unlike a keybinding, a mistranslated command RUNS — so an entry is all or
  // nothing, judged by the app's own compiler rather than a second checker here.
  writeLazygitConfig(`customCommands:
  - key: n
    context: files
    command: "git {{if .SelectedFile.HasUnstagedChanges}} add {{else}} reset {{end}} x"
  - key: E
    context: commits
    command: "git show {{.SelectedCommit.AuthorEmail}}"
  - key: x
    commandMenu:
      - key: a
        command: "echo a"
  - key: k
    context: files
    command: "echo hi"
    prompts:
      - type: input
        key: Note
        title: "Note?"
`);
  const report = await importLazygitConfig({ source: lazygitConfig() });
  await flushConfigWrites();

  // Nothing written at all: every entry here is unusable.
  expect(fs.existsSync(configPath())).toBe(false);
  const why = report.skipped.join("\n");
  expect(why).toContain("{{if .SelectedFile.HasUnstagedChanges}} is not supported");
  expect(why).toContain("unknown field {{.SelectedCommit.AuthorEmail}}");
  expect(why).toContain("commandMenu");
  // stage refuses a prompt whose answer is never interpolated; lazygit would
  // ask the question and drop the answer.
  expect(why).toContain('prompt "Note" is never used');
});

test("a prompt chain imports, with lazygit's two-part labels joined", async () => {
  writeLazygitConfig(`customCommands:
  - key: P
    context: remoteBranches
    command: "git push {{.SelectedRemoteBranch.RemoteName}} {{.Form.Kind}}"
    prompts:
      - type: menu
        key: Kind
        title: "Kind?"
        options:
          - name: feature
            description: "a feature branch"
            value: feature
            key: f
          - name: hotfix
            value: hotfix
`);
  const report = await importLazygitConfig({ source: lazygitConfig() });
  await flushConfigWrites();

  const [command] = saved().customCommands;
  // remoteBranches is stage's remotes panel — a tree holding both row kinds.
  expect(command.context).toBe("remotes");
  expect(command.prompts).toEqual([
    {
      type: "menu",
      key: "Kind",
      title: "Kind?",
      // lazygit renders name and description as two halves of one row; stage has
      // one label, so they join instead of the description being lost.
      options: [
        { value: "feature", label: "feature — a feature branch" },
        { value: "hotfix", label: "hotfix" },
      ],
    },
  ]);
  expect(compileCustomCommands(saved().customCommands).errors).toEqual([]);
  expect(report.skipped.join("\n")).toContain("per-option shortcut key");
});
