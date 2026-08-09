#!/usr/bin/env bun
/**
 * Push apps/website/public/flows into the R2 bucket the Worker serves them
 * from.
 *
 *   bun run flows:upload        # from the repo root
 *
 * Recordings are not in git (.gitignore explains why), so this is how they get
 * from a re-record to the site. Re-run after `bun run website:flows`.
 *
 * Keys mirror the URL exactly — `flows/review.mp4` answers `/flows/review.mp4`
 * — so the docs' hard-coded paths keep working with nothing to translate.
 */
import { readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const FLOWS_DIR = path.join(REPO_ROOT, "apps/website/public/flows");
const BUCKET = "stage-assets";

// R2 stores the content type as object metadata; without it the Worker would
// hand a video back as application/octet-stream and the browser would download
// rather than play it.
const CONTENT_TYPES: Record<string, string> = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
};

if (!existsSync(FLOWS_DIR)) {
  console.error(`no recordings at ${FLOWS_DIR} — run \`bun run website:flows\` first`);
  process.exit(1);
}

const files = (await readdir(FLOWS_DIR)).filter((name) => CONTENT_TYPES[path.extname(name)]);
if (files.length === 0) {
  console.error(`${FLOWS_DIR} holds no recordings — run \`bun run website:flows\` first`);
  process.exit(1);
}

for (const name of files) {
  const contentType = CONTENT_TYPES[path.extname(name)]!;
  const proc = Bun.spawn(
    [
      "bunx",
      "wrangler",
      "r2",
      "object",
      "put",
      `${BUCKET}/flows/${name}`,
      "--file",
      path.join(FLOWS_DIR, name),
      "--content-type",
      contentType,
      "--remote",
    ],
    { cwd: path.join(REPO_ROOT, "apps/worker"), stdout: "inherit", stderr: "inherit" },
  );
  if ((await proc.exited) !== 0) {
    console.error(`failed uploading ${name}`);
    process.exit(1);
  }
  console.log(`uploaded flows/${name}`);
}

console.log(`\n${files.length} file(s) in ${BUCKET}`);
