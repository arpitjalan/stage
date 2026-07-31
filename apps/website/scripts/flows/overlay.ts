/**
 * Renders the burned-in overlay strip: keycaps plus a short label.
 *
 * ffmpeg does the compositing, but it cannot draw the text — the bundled build
 * has no `drawtext` (compiled without libfreetype), and Homebrew's formula does
 * not enable it, so this is not a reinstall away. Rendering in a browser turns
 * that constraint into an advantage: the caps are styled with real CSS and can
 * look like keys rather than the plain rectangles `drawbox` would give.
 */

import { existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { mkdtemp, rm, writeFile } from "node:fs/promises";

const CHROME_CANDIDATES = [
  process.env["CHROME_PATH"] ?? "",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].filter(Boolean);

function chromePath() {
  const found = CHROME_CANDIDATES.find((candidate) => existsSync(candidate));
  if (!found) {
    throw new Error(
      "no Chrome/Chromium found for overlay rendering — set CHROME_PATH to a browser binary",
    );
  }
  return found;
}

function escapeHtml(text: string) {
  return text.replace(/[&<>]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[ch]!);
}

/**
 * The strip's own markup. Sized in absolute pixels rather than rem: this is
 * rendered once at video resolution and never reflows, so the numbers are the
 * design.
 */
function html(caps: string[], label: string, width: number, height: number, scale: number) {
  const px = (n: number) => `${Math.round(n * scale)}px`;
  const keys = caps
    .map((cap) => `<kbd>${escapeHtml(cap)}</kbd>`)
    .join('<span class="plus">+</span>');
  return `<!doctype html>
<meta charset="utf-8">
<style>
  html, body { margin: 0; background: transparent; }
  body {
    width: ${width}px; height: ${height}px;
    display: flex; align-items: center; justify-content: center; gap: ${px(14)};
    font-family: "Geist", -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .strip {
    display: flex; align-items: center; gap: ${px(14)};
    padding: ${px(13)} ${px(22)};
    border-radius: ${px(14)};
    /* Sits over live terminal output, so it needs its own surface — the frames
       underneath are arbitrary colours. */
    background: rgba(12, 12, 15, 0.88);
    box-shadow: 0 ${px(8)} ${px(30)} rgba(0, 0, 0, 0.45);
  }
  kbd {
    display: inline-flex; align-items: center; justify-content: center;
    min-width: ${px(34)}; height: ${px(34)}; padding: 0 ${px(11)};
    font-family: inherit; font-size: ${px(19)}; font-weight: 600; line-height: 1;
    color: #f0f0f2;
    background: #24242c;
    border: 1px solid #3a3a45;
    /* The lip that makes it read as a physical key rather than a chip. */
    border-bottom-width: ${px(3)};
    border-radius: ${px(8)};
  }
  .plus { color: #9d9daa; font-size: ${px(17)}; font-weight: 500; }
  .label { color: #d4d4d8; font-size: ${px(21)}; font-weight: 500; letter-spacing: -0.01em; }
</style>
<div class="strip">
  ${keys}
  ${label ? `<span class="label">${escapeHtml(label)}</span>` : ""}
</div>`;
}

/**
 * Render one overlay strip to a transparent PNG.
 *
 * `--default-background-color=00000000` is what keeps the page transparent;
 * without it Chrome paints white and the strip ships with a card behind it.
 */
export async function renderOverlay(options: {
  caps: string[];
  label: string;
  width: number;
  height: number;
  out: string;
  /** Device-pixel multiplier of the video this strip is composited onto. The
   *  strip is rendered AT video resolution, so every dimension below is in real
   *  pixels — without scaling, a 2x video gets a half-size strip. */
  scale: number;
}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "stage-flow-overlay-"));
  const page = path.join(dir, "overlay.html");
  await writeFile(page, html(options.caps, options.label, options.width, options.height, options.scale));
  const proc = Bun.spawn(
    [
      chromePath(),
      "--headless",
      "--disable-gpu",
      "--hide-scrollbars",
      "--default-background-color=00000000",
      `--window-size=${options.width},${options.height}`,
      `--screenshot=${options.out}`,
      `file://${page}`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  await rm(dir, { recursive: true, force: true });
  if (code !== 0 || !existsSync(options.out)) {
    throw new Error(`overlay render failed:\n${stderr}`);
  }
}
