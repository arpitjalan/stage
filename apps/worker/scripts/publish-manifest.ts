#!/usr/bin/env bun
/**
 * Write the release manifest and put it in R2, where the Worker serves it at
 * /latest.json.
 *
 *   bun scripts/publish-manifest.ts --tag v0.1.1 --artifacts ../../artifacts
 *
 * Published by release.yml, NOT by a site deploy: deploys here are manual, and
 * a manifest that waits for one would tell every installer to fetch the
 * PREVIOUS release until somebody remembered — silently, and for as long as it
 * took. A release publishes its own manifest or it does not publish one.
 *
 * DISCOVERY ONLY — version and where the bytes are. No checksums: install.sh
 * verifies against the checksums.txt in the GitHub release, so a compromised
 * stagetui.com can point at the wrong RELEASE but cannot make a tampered
 * binary verify. Putting digests here too would leave two copies with no
 * stated authority, and the weaker one would eventually get trusted.
 */
import { readdir, writeFile } from "node:fs/promises";
import path from "node:path";

const argv = process.argv.slice(2);
const argOf = (name: string) => {
  const at = argv.indexOf(name);
  return at === -1 ? undefined : argv[at + 1];
};

const tag = argOf("--tag");
const artifacts = argOf("--artifacts");
if (tag === undefined || artifacts === undefined) {
  console.error("usage: publish-manifest.ts --tag <v0.0.0> --artifacts <dir> [--dry-run]");
  process.exit(1);
}

const REPO = process.env["STAGE_REPO"] ?? "nikok6/stage";

// Targets come from the binaries that were actually built, so a platform added
// to release.yml's matrix appears here without this script being edited — and
// one that FAILED to build cannot be advertised.
const targets = (await readdir(artifacts))
  .filter((name) => name.startsWith("stage-") && !name.endsWith(".txt"))
  .map((name) => name.slice("stage-".length))
  .sort();

if (targets.length === 0) {
  console.error(`no stage-* binaries in ${artifacts}`);
  process.exit(1);
}

const manifest = {
  version: tag.replace(/^v/, ""),
  tag,
  assets: Object.fromEntries(
    targets.map((target) => [
      target,
      `https://github.com/${REPO}/releases/download/${tag}/stage-${target}`,
    ]),
  ),
};

const out = path.join(artifacts, "latest.json");
await writeFile(out, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(JSON.stringify(manifest, null, 2));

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
    "stage-assets/latest.json",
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
console.log(`\npublished latest.json for ${tag} (${targets.length} targets)`);
