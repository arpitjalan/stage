import { afterEach, beforeEach, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  clearEntries,
  formatCommandLine,
  getEntries,
  logCommand,
  runLogged,
  subscribe,
} from "./cmdlog";
import { runGitText } from "./gitRunner";
import { executeInteractivePlan, stageFile } from "./mutations";
import { planFromEntries, planRebaseRange } from "./rebase";
import { loadStatus } from "./status";

let root: string;
const git = (args: string) => execSync(`git ${args}`, { cwd: root, encoding: "utf8" });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "stage-cmdlog-test-"));
  git("init -q -b main");
  git("config user.email t@t");
  git("config user.name t");
  clearEntries();
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  clearEntries();
});

test("mutations log their git commands; reads never do", async () => {
  fs.writeFileSync(path.join(root, "a.txt"), "hello\n");

  // A read OUTSIDE the queue — the refresh traffic the log must never show.
  await loadStatus(root);
  expect(getEntries()).toEqual([]);

  // A queued mutation logs exactly what it ran.
  const status = await loadStatus(root);
  await stageFile(root, status.entries[0]!);

  const texts = getEntries().map((entry) => entry.text);
  expect(texts).toEqual(["git add -- a.txt"]);
  expect(git("diff --cached --name-only").trim()).toBe("a.txt");
});

test("reads racing a mutation stay unlogged (context, not a flag)", async () => {
  fs.writeFileSync(path.join(root, "a.txt"), "hello\n");

  // Hold a logged "mutation" open across an await, and run a read WHILE it is
  // suspended: a boolean "in mutation" flag would be true during the read and
  // mislabel it; the AsyncLocalStorage context must not. (A read fired before
  // the task starts would pass even with a flag — this ordering is the one
  // that tells them apart.)
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const mutation = runLogged(async () => {
    await gate; // suspended mid-context while the read below runs
    await runGitText(["add", "--", "a.txt"], { cwd: root });
  });
  await runGitText(["status", "--porcelain"], { cwd: root });
  release();
  await mutation;

  const commands = getEntries().filter((entry) => entry.kind === "command");
  expect(commands.map((entry) => entry.text)).toEqual(["git add -- a.txt"]);
});

test("the rebase-plan editor's execute logs its rebase (regression: it once bypassed the queue)", async () => {
  const write = (name: string, content: string, subject: string) => {
    fs.writeFileSync(path.join(root, name), content);
    git("add -A");
    git(`commit -qm "${subject}"`);
  };
  write("a.txt", "a\n", "A");
  write("b.txt", "b\n", "B");
  const fromSha = git("rev-parse HEAD").trim();
  write("c.txt", "c\n", "C");

  const plan = await planRebaseRange(root, fromSha);
  if ("error" in plan) throw new Error(plan.error);
  clearEntries(); // only the execution below may log
  // planFromEntries flips the panel's newest-first rows into todo order,
  // exactly as the plan editor's execute does.
  await executeInteractivePlan(
    root,
    planFromEntries(
      plan.baseArgs,
      plan.commits.map((commit) => ({ action: "pick" as const, sha: commit.sha })),
    ),
  );

  const texts = getEntries().map((entry) => entry.text);
  expect(texts.some((text) => text.includes("git rebase --interactive"))).toBe(true);
  expect(git("log --format=%s").trim().split("\n")).toEqual(["C", "B", "A"]);
});

test("formatCommandLine quotes only what needs it", () => {
  expect(formatCommandLine(["git", "add", "--", "a.txt"])).toBe("git add -- a.txt");
  expect(formatCommandLine(["git", "add", "--", "has space.txt"])).toBe(
    "git add -- 'has space.txt'",
  );
  expect(formatCommandLine(["git", "commit", "-m", "it's"])).toBe("git commit -m 'it'\\''s'");
  expect(formatCommandLine(["git", "add", ""])).toBe("git add ''");
});

test("entries are single-line, capped, and notify subscribers", () => {
  let notified = 0;
  const unsubscribe = subscribe(() => {
    notified += 1;
  });

  logCommand("line one\nline two");
  expect(getEntries()[0]!.text).toBe("line one ⏎ line two");
  expect(notified).toBe(1);

  for (let i = 0; i < 600; i += 1) {
    logCommand(`cmd ${i}`);
  }
  const entries = getEntries();
  expect(entries.length).toBe(500);
  // The ring keeps the TAIL: the newest entry survives, the oldest fell off.
  expect(entries[entries.length - 1]!.text).toBe("cmd 599");
  expect(entries.some((entry) => entry.text === "line one ⏎ line two")).toBe(false);

  unsubscribe();
  logCommand("after unsubscribe");
  expect(notified).toBe(601);
});
