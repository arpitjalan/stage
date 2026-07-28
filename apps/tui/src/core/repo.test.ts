import { describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { detectRepo } from "./repo";

describe("detectRepo", () => {
  test("a real repo resolves; a plain dir and a vanished one both read as null", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stage-detect-"));
    try {
      expect(await detectRepo(dir)).toBeNull();
      execSync("git init -q -b main", { cwd: dir });
      expect((await detectRepo(dir))?.root).toBe(fs.realpathSync(dir));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    // The switcher's dead-entry path depends on this: a removed directory must
    // answer null, not throw the spawn's ENOENT.
    expect(await detectRepo(dir)).toBeNull();
  });

  // A recorded root can come back as something OTHER than a missing dir: a file
  // took the name, or the dir turned unsearchable. Both fail inside posix_spawn
  // — before git runs, so not a GitError — and both used to escape as a raw
  // throw that the un-awaited switch turned into a process-killing
  // unhandledRejection.
  test("a path that exists but cannot be entered reads as null, never a throw", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "stage-detect-"));
    try {
      const file = path.join(base, "not-a-dir");
      fs.writeFileSync(file, "");
      expect(await detectRepo(file)).toBeNull(); // ENOTDIR

      // Root ignores the permission bits, so the EACCES half only means
      // something unprivileged.
      if (process.getuid?.() !== 0) {
        const locked = path.join(base, "locked");
        fs.mkdirSync(locked);
        fs.chmodSync(locked, 0o000);
        try {
          expect(await detectRepo(locked)).toBeNull(); // EACCES
        } finally {
          fs.chmodSync(locked, 0o700);
        }
      }
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
