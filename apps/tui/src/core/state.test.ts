import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  flushStateWrites,
  forgetRecentRepo,
  forgetShellCommand,
  readState,
  recordRecentRepo,
  recordShellCommand,
  saveState,
  statePath,
} from "./state";

// statePath honors XDG_CONFIG_HOME, which also keeps these tests away from the
// real ~/.config.
let configDir: string;
let previousXdg: string | undefined;

beforeEach(() => {
  configDir = fs.mkdtempSync(path.join(os.tmpdir(), "stage-state-"));
  previousXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = configDir;
});

afterEach(async () => {
  // A straggler write would land in the NEXT test's sandbox.
  await flushStateWrites();
  if (previousXdg === undefined) {
    delete process.env.XDG_CONFIG_HOME;
  } else {
    process.env.XDG_CONFIG_HOME = previousXdg;
  }
  fs.rmSync(configDir, { recursive: true, force: true });
});

/** Write the state file directly (seeding a shape saveState would not produce). */
function writeRawState(content: string) {
  fs.mkdirSync(path.dirname(statePath()), { recursive: true });
  fs.writeFileSync(statePath(), content);
}

function readRawState(): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(statePath(), "utf8"));
}

describe("state file", () => {
  test("a missing file reads as empty state", async () => {
    expect(await readState()).toEqual({});
  });

  test("corrupt JSON, an array, and a scalar all read as empty state", async () => {
    writeRawState("{ not json");
    expect(await readState()).toEqual({});
    writeRawState('["/repo"]');
    expect(await readState()).toEqual({});
    writeRawState("42");
    expect(await readState()).toEqual({});
  });

  test("non-string recentRepos entries are dropped, not surfaced", async () => {
    writeRawState(JSON.stringify({ recentRepos: ["/a", 7, null, "/b"] }));
    expect(await readState()).toEqual({ recentRepos: ["/a", "/b"] });
  });

  test("saveState preserves keys this version does not know about", async () => {
    writeRawState(JSON.stringify({ lastUpdateCheck: 1234, futureSetting: { nested: true } }));
    await saveState({ recentRepos: ["/repo"] });
    const raw = readRawState();
    expect(raw.lastUpdateCheck).toBe(1234);
    expect(raw.futureSetting).toEqual({ nested: true });
    expect(raw.recentRepos).toEqual(["/repo"]);
  });

  test("recordRecentRepo dedups to the front", async () => {
    await recordRecentRepo("/a");
    await recordRecentRepo("/b");
    await recordRecentRepo("/c");
    await recordRecentRepo("/a");
    expect((await readState()).recentRepos).toEqual(["/a", "/c", "/b"]);
  });

  test("the list caps at 20, dropping the oldest", async () => {
    for (let index = 0; index < 21; index += 1) {
      await recordRecentRepo(`/repo-${index}`);
    }
    const recent = (await readState()).recentRepos!;
    expect(recent.length).toBe(20);
    expect(recent[0]).toBe("/repo-20");
    expect(recent).not.toContain("/repo-0");
    expect(recent[19]).toBe("/repo-1");
  });

  test("concurrent records chain — neither write is lost", async () => {
    // Without the chained read-modify-write both would build on the same
    // stale read and the second would clobber the first.
    await Promise.all([recordRecentRepo("/one"), recordRecentRepo("/two")]);
    expect((await readState()).recentRepos!.sort()).toEqual(["/one", "/two"]);
  });

  test("forgetRecentRepo removes exactly the one entry", async () => {
    await recordRecentRepo("/a");
    await recordRecentRepo("/b");
    await recordRecentRepo("/c");
    await forgetRecentRepo("/b");
    expect((await readState()).recentRepos).toEqual(["/c", "/a"]);
  });

  test("forgetting an entry that is not there leaves the list alone", async () => {
    await recordRecentRepo("/a");
    await forgetRecentRepo("/nope");
    expect((await readState()).recentRepos).toEqual(["/a"]);
  });

  test("a successful write leaves no temp file behind", async () => {
    await recordRecentRepo("/a");
    const entries = fs.readdirSync(path.dirname(statePath()));
    expect(entries).toEqual(["state.json"]);
  });

  test("shellHistory and recentRepos survive each other's writes", async () => {
    // They share one file and one write chain: a read-modify-write that
    // rebuilt the object rather than merging would silently drop the other.
    await recordShellCommand("git status");
    await recordRecentRepo("/a");
    await recordShellCommand("git log");
    await recordRecentRepo("/b");
    const state = await readState();
    expect(state.shellHistory).toEqual(["git log", "git status"]);
    expect(state.recentRepos).toEqual(["/b", "/a"]);
  });

  test("an unwritable state dir never throws out of a record", async () => {
    // The whole point of the best-effort contract: a repo hop must not fail
    // because the config dir is read-only.
    fs.mkdirSync(path.dirname(statePath()), { recursive: true });
    fs.chmodSync(path.dirname(statePath()), 0o500);
    try {
      await recordRecentRepo("/a");
      expect(await readState()).toEqual({});
    } finally {
      fs.chmodSync(path.dirname(statePath()), 0o700);
    }
  });
});

describe("shell command history", () => {
  test("records most-recent-first, and re-running one moves it without duplicating", async () => {
    await recordShellCommand("git status");
    await recordShellCommand("make test");
    await recordShellCommand("git status");
    expect((await readState()).shellHistory).toEqual(["git status", "make test"]);
  });

  test("the list caps at 1000, dropping the oldest", async () => {
    for (let index = 0; index < 1001; index += 1) {
      await recordShellCommand(`echo ${index}`);
    }
    const history = (await readState()).shellHistory!;
    expect(history.length).toBe(1000);
    expect(history[0]).toBe("echo 1000");
    expect(history).not.toContain("echo 0");
    expect(history[999]).toBe("echo 1");
  });

  test("a command typed with a LEADING SPACE is never recorded", async () => {
    // The shell's ignorespace, and the only privacy affordance the prompt has.
    await recordShellCommand(" curl -H 'Authorization: Bearer hunter2' example.com");
    expect((await readState()).shellHistory).toBeUndefined();
    // …and it does not disturb what is already there.
    await recordShellCommand("git status");
    await recordShellCommand("  secret");
    expect((await readState()).shellHistory).toEqual(["git status"]);
  });

  test("empty and whitespace-only commands are not recorded", async () => {
    await recordShellCommand("");
    await recordShellCommand("\t\n");
    expect((await readState()).shellHistory).toBeUndefined();
  });

  test("forgetShellCommand removes exactly the one entry", async () => {
    await recordShellCommand("git status");
    await recordShellCommand("deploy --prod");
    await recordShellCommand("make test");
    await forgetShellCommand("deploy --prod");
    expect((await readState()).shellHistory).toEqual(["make test", "git status"]);
  });

  test("forgetting a command that is not there leaves the list alone", async () => {
    await recordShellCommand("git status");
    await forgetShellCommand("never ran");
    expect((await readState()).shellHistory).toEqual(["git status"]);
  });

  test("non-string history entries are dropped, not surfaced", async () => {
    writeRawState(JSON.stringify({ shellHistory: ["ls", 7, null, "pwd"] }));
    expect((await readState()).shellHistory).toEqual(["ls", "pwd"]);
  });
});
