#!/usr/bin/env bun
/**
 * Copy the repo-root installer into the site's public/ so the build serves it
 * at /install.sh.
 *
 * A COPY, not a move: the root is where CI parses it (`sh -n install.sh`),
 * where the README's github.com URL resolves, and what `raw/main` serves — so
 * a checkout is still the source of truth and the github.com command keeps
 * working for anyone who prefers it to a personal domain.
 *
 * Runs as part of `astro build` rather than being committed, so the copy can
 * never be a stale second version of the script.
 */
import { copyFile, stat } from "node:fs/promises";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const SOURCE = path.join(REPO_ROOT, "install.sh");
const DEST = path.join(REPO_ROOT, "apps/website/public/install.sh");

const source = await stat(SOURCE).catch(() => null);
if (source === null || source.size === 0) {
  // Publishing an empty or missing installer would hand `curl … | sh` nothing
  // to run, which fails silently rather than loudly.
  console.error(`no installer at ${SOURCE}`);
  process.exit(1);
}

await copyFile(SOURCE, DEST);
console.log(`install.sh → public/ (${source.size} bytes)`);
