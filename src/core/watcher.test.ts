import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { watchRepo } from "./watcher";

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

describe("watchRepo behavior", () => {
  test("worktree writes trigger a (debounced) refresh", async () => {
    let fired = 0;
    dispose = watchRepo(root, gitDir(), gitDir(), () => (fired += 1));
    await Bun.sleep(50);
    fs.writeFileSync(path.join(root, "file.txt"), "hello\n");
    await waitFor(() => fired >= 1);
    expect(fired).toBeGreaterThanOrEqual(1);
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
