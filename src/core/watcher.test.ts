import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { classifyBurst, classifyWatchEvent, type RefreshSignal, watchRepo } from "./watcher";

let root: string;
let dispose: (() => void) | null = null;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "stage-watcher-test-"));
  execSync("git init -q", { cwd: root });
});

afterEach(() => {
  dispose?.();
  dispose = null;
  fs.rmSync(root, { recursive: true, force: true });
});

const gitDir = () => path.join(root, ".git");

function waitFor(predicate: () => boolean, timeoutMs = 2000) {
  return new Promise<void>((resolve, reject) => {
    const startedAt = Date.now();
    const tick = () => {
      if (predicate()) {
        resolve();
      } else if (Date.now() - startedAt > timeoutMs) {
        reject(new Error("waitFor timed out"));
      } else {
        setTimeout(tick, 25);
      }
    };
    tick();
  });
}

describe("burst classification (the loader-split / reindex-gate source of truth)", () => {
  // gitPrefix ".git" is the in-tree case (fs.watch reports ".git/…" paths).
  const GP = ".git";

  test("routes a single event by channel", () => {
    // .git signal files/prefixes → the full channel.
    expect(classifyWatchEvent(GP, ".git/HEAD")).toBe("signal");
    expect(classifyWatchEvent(GP, ".git/index")).toBe("signal");
    expect(classifyWatchEvent(GP, ".git/refs/heads/feature")).toBe("signal");
    expect(classifyWatchEvent(GP, ".git/rebase-merge/done")).toBe("signal");
    // .git churn the panels never display → dropped.
    expect(classifyWatchEvent(GP, ".git/objects/ab/cdef")).toBe("git-noise");
    expect(classifyWatchEvent(GP, ".git/index.lock")).toBe("git-noise");
    // Working-tree paths → the worktree channel.
    expect(classifyWatchEvent(GP, "src/app.ts")).toBe("worktree");
    expect(classifyWatchEvent(GP, "README.md")).toBe("worktree");
    // A filename-less event can't be placed → conservatively a signal.
    expect(classifyWatchEvent(GP, null)).toBe("signal");
  });

  test(".git-internal-only burst → full, no worktree touch", () => {
    const burst = classifyBurst(GP, [".git/HEAD", ".git/refs/heads/main", ".git/objects/aa/bb"]);
    expect(burst).toEqual({ cause: "full", hasWorktreePaths: false, fires: true });
  });

  test("worktree-only burst → worktree class, worktree-touched", () => {
    const burst = classifyBurst(GP, ["src/app.ts", "notes.txt"]);
    expect(burst).toEqual({ cause: "worktree", hasWorktreePaths: true, fires: true });
  });

  test("mixed burst (checkout: files + HEAD) → full AND worktree-touched", () => {
    // A checkout rewrites files and moves HEAD in one debounce window: the
    // loaders must run FULL, yet the fff index is stale — both flags true.
    const burst = classifyBurst(GP, ["src/app.ts", ".git/HEAD", ".git/index"]);
    expect(burst).toEqual({ cause: "full", hasWorktreePaths: true, fires: true });
  });

  test("a burst of only git-noise never fires", () => {
    const burst = classifyBurst(GP, [".git/objects/aa/bb", ".git/index.lock"]);
    expect(burst.fires).toBe(false);
  });

  test("null gitPrefix (external .git) treats every named path as worktree", () => {
    // Linked worktrees watch their external .git separately; the root watcher's
    // in-tree events are then all worktree paths.
    expect(classifyWatchEvent(null, "src/app.ts")).toBe("worktree");
    expect(classifyBurst(null, ["a.txt", null])).toEqual({
      cause: "full", // the null event forces the signal
      hasWorktreePaths: true,
      fires: true,
    });
  });
});

describe("watchRepo behavior", () => {
  test("worktree writes trigger a (debounced) worktree-class refresh", async () => {
    const signals: RefreshSignal[] = [];
    dispose = watchRepo(root, gitDir(), gitDir(), (signal) => signals.push(signal));
    // Let the watcher AND any late-delivered `git init` .git-creation events
    // (beforeEach) drain first — under the parallel-shard runner they arrive
    // slowly and would otherwise coalesce into this write's debounce window,
    // flipping the class to "full". Same settle+reset guard the sibling tests
    // use for exactly this coalescing.
    await Bun.sleep(400);
    signals.length = 0;
    fs.writeFileSync(path.join(root, "file.txt"), "hello\n");
    await waitFor(() => signals.length >= 1);
    expect(signals[0]).toEqual({ cause: "worktree", worktreeTouched: true });
  });

  test("a .git ref write is the FULL class (branches must reload)", async () => {
    const signals: RefreshSignal[] = [];
    fs.writeFileSync(path.join(root, "seed.txt"), "x\n");
    execSync("git add -A && git -c user.email=t@t -c user.name=t commit -qm seed", { cwd: root });
    dispose = watchRepo(root, gitDir(), gitDir(), (signal) => signals.push(signal));
    await Bun.sleep(400);
    signals.length = 0;
    execSync("git branch feature", { cwd: root });
    await waitFor(() => signals.length >= 1);
    expect(signals.every((s) => s.cause === "full")).toBe(true);
  });

  test("GITIGNORED dir writes skip the git channel and land on the ignored one", async () => {
    let fired = 0;
    const ignoredBursts: string[][] = [];
    fs.writeFileSync(path.join(root, ".gitignore"), "node_modules/\n");
    fs.mkdirSync(path.join(root, "node_modules", "pkg"), { recursive: true });
    dispose = watchRepo(
      root,
      gitDir(),
      gitDir(),
      () => (fired += 1),
      undefined,
      (paths) => ignoredBursts.push(paths),
    );
    await Bun.sleep(400); // let watcher setup + any initial events settle
    fired = 0;
    ignoredBursts.length = 0;
    fs.writeFileSync(path.join(root, "node_modules", "pkg", "index.js"), "x\n");
    fs.writeFileSync(path.join(root, "node_modules", "pkg", "other.js"), "y\n");
    await waitFor(() => ignoredBursts.length >= 1);
    expect(fired).toBe(0); // the git views never hear about it
    expect(ignoredBursts.flat().some((p) => p.includes("index.js"))).toBe(true);
  });

  test("an UN-ignored node_modules is real signal now (the old list's false skip)", async () => {
    // No .gitignore at all: these files WOULD appear in the git views, so
    // the git channel must fire — the exact case the hardcoded list broke.
    let fired = 0;
    fs.mkdirSync(path.join(root, "node_modules", "pkg"), { recursive: true });
    dispose = watchRepo(root, gitDir(), gitDir(), () => (fired += 1));
    await Bun.sleep(400);
    fired = 0;
    fs.writeFileSync(path.join(root, "node_modules", "pkg", "index.js"), "x\n");
    await waitFor(() => fired >= 1);
    expect(fired).toBeGreaterThanOrEqual(1);
  });

  // Pins check-ignore's INDEX-AWARENESS, the property the classifier's
  // single-spawn design rests on (a tracked path never reports ignored).
  test("a TRACKED file inside a gitignored dir refreshes (force-added case)", async () => {
    let fired = 0;
    fs.writeFileSync(path.join(root, ".gitignore"), "dist/\n");
    fs.mkdirSync(path.join(root, "dist"));
    fs.writeFileSync(path.join(root, "dist", "kept.js"), "k\n");
    execSync("git add -f dist/kept.js", { cwd: root });
    dispose = watchRepo(root, gitDir(), gitDir(), () => (fired += 1));
    await Bun.sleep(400);
    fired = 0;
    fs.writeFileSync(path.join(root, "dist", "kept.js"), "edited\n");
    await waitFor(() => fired >= 1);
    expect(fired).toBeGreaterThanOrEqual(1);
  });

  test("a .gitignore edit is ALWAYS the git channel (rules re-derive everything)", async () => {
    let fired = 0;
    fs.writeFileSync(path.join(root, ".gitignore"), "dist/\n");
    dispose = watchRepo(root, gitDir(), gitDir(), () => (fired += 1));
    await Bun.sleep(400);
    fired = 0;
    fs.writeFileSync(path.join(root, ".gitignore"), "dist/\n.env\n");
    await waitFor(() => fired >= 1);
    expect(fired).toBeGreaterThanOrEqual(1);
  });

  test("no refresh fires after dispose, even with a pending debounce", async () => {
    let fired = 0;
    const stop = watchRepo(root, gitDir(), gitDir(), () => (fired += 1));
    await Bun.sleep(50);
    fs.writeFileSync(path.join(root, "file.txt"), "hello\n");
    // Dispose inside the debounce window: the queued timer must not fire.
    await Bun.sleep(50);
    stop();
    await Bun.sleep(600);
    expect(fired).toBe(0);
  });
});
