#!/usr/bin/env bun
/**
 * Print a generated fragment back as plain text, one line per terminal row.
 * Verifies crop geometry and row alignment without opening a browser:
 *
 *   bun scripts/mockups/preview.ts staging
 */

import path from "node:path";

const OUT_DIR = path.join(import.meta.dir, "../../src/generated/mockups");
const [shot = "hero", theme = "dark"] = process.argv.slice(2);

const file = path.join(OUT_DIR, `${shot}.${theme}.html`);
const html = await Bun.file(file).text();
const rows = [...html.matchAll(/<div class="tm-row">(.*?)<\/div>/g)];
if (!rows.length) {
  console.error(`no rows in ${file} — is the shot captured?`);
  process.exit(1);
}

const geometry = /--tm-cols:(\d+);--tm-rows:(\d+)/.exec(html);
console.log(`${shot}.${theme}: ${geometry?.[1]}x${geometry?.[2]}`);
for (const row of rows) {
  const text = row[1]!
    .replace(/<[^>]+>/g, "")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
  console.log(`|${text}|`);
}
