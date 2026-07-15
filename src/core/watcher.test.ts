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

  test("noisy build directories do not trigger refreshes", async () => {
    let fired = 0;
    fs.mkdirSync(path.join(root, "node_modules", "pkg"), { recursive: true });
    dispose = watchRepo(root, gitDir(), gitDir(), () => (fired += 1));
    await Bun.sleep(400); // let watcher setup + any initial events settle
    fired = 0;
    fs.writeFileSync(path.join(root, "node_modules", "pkg", "index.js"), "x\n");
    fs.writeFileSync(path.join(root, "node_modules", "pkg", "other.js"), "y\n");
    await Bun.sleep(600); // > debounce window
    expect(fired).toBe(0);
  });

  test("a NESTED build dir is not noise — tracked packages/x/build sources must refresh", async () => {
    let fired = 0;
    fs.mkdirSync(path.join(root, "packages", "x", "build"), { recursive: true });
    dispose = watchRepo(root, gitDir(), gitDir(), () => (fired += 1));
    await Bun.sleep(400);
    fired = 0;
    fs.writeFileSync(path.join(root, "packages", "x", "build", "main.ts"), "x\n");
    await waitFor(() => fired >= 1);
    expect(fired).toBeGreaterThanOrEqual(1);
  });

  test("a TOP-LEVEL build dir stays noise", async () => {
    let fired = 0;
    fs.mkdirSync(path.join(root, "build"), { recursive: true });
    dispose = watchRepo(root, gitDir(), gitDir(), () => (fired += 1));
    await Bun.sleep(400);
    fired = 0;
    fs.writeFileSync(path.join(root, "build", "artifact.js"), "x\n");
    await Bun.sleep(600); // > debounce window
    expect(fired).toBe(0);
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
