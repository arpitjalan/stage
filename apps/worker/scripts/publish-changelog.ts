#!/usr/bin/env bun
/**
 * Slice CHANGELOG.md by version, and publish it where the app can read it.
 *
 *   bun scripts/publish-changelog.ts --tag v0.1.1 --notes-out notes.md
 *
 * Two jobs, both from the one file, so the GitHub release body and the notes
 * the app shows after an upgrade are the same words:
 *
 *   --notes-out   write THIS tag's section, for `gh release create --notes-file`
 *   (default)     upload every version as releases.json, which the app slices
 *                 by range — someone upgrading 0.1.0 -> 0.1.3 wants all three,
 *                 not just the newest.
 *
 * The whole file is republished each release rather than appended to the
 * previous object: a failed release then cannot leave a half-written history
 * behind, and there is no read-modify-write to race.
 */
import { readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const argv = process.argv.slice(2);
const argOf = (name: string) => {
  const at = argv.indexOf(name);
  return at === -1 ? undefined : argv[at + 1];
};

const tag = argOf("--tag");
if (tag === undefined) {
  console.error("usage: publish-changelog.ts --tag <v0.0.0> [--notes-out <file>] [--dry-run]");
  process.exit(1);
}

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const source = await readFile(path.join(REPO_ROOT, "CHANGELOG.md"), "utf8");

/**
 * Every `## <heading>` section, in file order. Anything above the first one is
 * preamble and belongs to no version.
 */
const sections: { heading: string; body: string }[] = [];
for (const chunk of source.split(/^## /m).slice(1)) {
  const newline = chunk.indexOf("\n");
  sections.push({
    heading: (newline === -1 ? chunk : chunk.slice(0, newline)).trim(),
    body: (newline === -1 ? "" : chunk.slice(newline + 1)).trim(),
  });
}

const notesOut = argOf("--notes-out");
if (notesOut !== undefined) {
  const wanted = sections.find((section) => section.heading === tag);
  if (wanted === undefined) {
    // Loud on purpose. Publishing a release with empty notes is worse than not
    // publishing one: the gap is invisible afterwards, and the app would show
    // a blank changelog for a version that plainly changed something.
    console.error(
      `CHANGELOG.md has no "## ${tag}" section.\n` +
        `Rename "## Unreleased" to "## ${tag}" before tagging.\n` +
        `Found: ${sections.map((section) => section.heading).join(", ") || "(none)"}`,
    );
    process.exit(1);
  }
  await writeFile(notesOut, `${wanted.body}\n`);
  console.log(`wrote ${notesOut} (${wanted.body.length} bytes) for ${tag}`);
}

// Released versions only: "Unreleased" is a staging area, and the app asks
// "what changed between two versions I have run", which it can never be.
const releases = sections
  .filter((section) => /^v[0-9]/.test(section.heading))
  .map((section) => ({
    tag: section.heading,
    version: section.heading.replace(/^v/, ""),
    notes: section.body,
  }));

if (releases.length === 0) {
  console.error("CHANGELOG.md has no released version sections");
  process.exit(1);
}

const out = path.join(os.tmpdir(), "releases.json");
await writeFile(out, `${JSON.stringify(releases, null, 2)}\n`);
console.log(`releases.json: ${releases.map((release) => release.tag).join(", ")}`);

if (argv.includes("--dry-run")) {
  console.log(`\n(dry run — wrote ${out}, nothing uploaded)`);
  process.exit(0);
}

const proc = Bun.spawn(
  [
    "bunx",
    "wrangler",
    "r2",
    "object",
    "put",
    "stage-assets/releases.json",
    "--file",
    out,
    "--content-type",
    "application/json",
    "--remote",
  ],
  { cwd: path.resolve(import.meta.dir, ".."), stdout: "inherit", stderr: "inherit" },
);
if ((await proc.exited) !== 0) {
  console.error("upload failed");
  process.exit(1);
}
console.log(`\npublished releases.json (${releases.length} version(s))`);
