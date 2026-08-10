#!/usr/bin/env bun
/**
 * Stills for the docs pages, captured from the REAL binary.
 *
 * Separate from the landing mockups (../mockups), which emit theme-aware HTML
 * fragments for an Astro component. A docs page is Markdown and cannot import a
 * component, so these are PNGs referenced with an `img` tag — one theme, the
 * same dark capture the flow videos use.
 *
 *   bun run stills            # every still
 *   bun run stills -- diff-split
 */

import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { loadConfig, toConfigFile, type StageConfig } from "../../../tui/src/core/config";
import { seedFixture } from "../mockups/fixture";
import { Session } from "../mockups/termctrl";

const REPO_ROOT = path.resolve(import.meta.dir, "../../../..");
const ENTRY = path.join(REPO_ROOT, "apps/tui/src/main.tsx");
// Alongside the recordings: one generated-media directory, so one gitignore
// rule, one upload, and one prefix the Worker serves from R2.
const OUT_DIR = path.join(REPO_ROOT, "apps/website/public/flows");
const TERMCTRL = path.join(REPO_ROOT, "apps/tui/node_modules/.bin/termctrl");

/** Matches the flow videos, so a still and a clip on one page agree. */
const THEME = "github-dark-high-contrast";

interface Still {
  id: string;
  cols: number;
  rows: number;
  config: Partial<Omit<StageConfig, "keys">>;
  /** Keys driven before the screen is saved. One key per entry. */
  setup: Array<{ keys: string[]; waitFor?: string; settleMs?: number }>;
  /**
   * Columns to keep, from the left edge. A docs page is about 640px wide, so
   * the readable limit is roughly 70 columns — past that each character gets
   * fewer than 9 pixels and no amount of resolution helps. Cropping to the pane
   * the still is ABOUT beats shrinking the whole screen.
   */
  crop?: { fromCol: number; cols: number };
  note: string;
}

const BASE = { fileTree: false, autoFetch: false, confirmOnQuit: false } as const;

const STILLS: Still[] = [
  {
    id: "diff-split",
    cols: 116,
    rows: 24,
    config: { ...BASE, diffLayout: "split" },
    setup: [{ keys: ["text:0"], settleMs: 1500 }],
    // Drop the sidebar: the comparison is about the diff pane. The sidebar is
    // `sidebarWidth` of the terminal (0.3 by default), so it ends at column 35
    // of 116 — one column further and the crop keeps a sliver of the panels.
    crop: { fromCol: 35, cols: 81 },
    note: "The same hunk side by side.",
  },
  {
    id: "diff-stack",
    cols: 116,
    rows: 24,
    config: { ...BASE, diffLayout: "stack" },
    setup: [{ keys: ["text:0"], settleMs: 1500 }],
    crop: { fromCol: 35, cols: 81 },
    note: "The same hunk in one column.",
  },
];

async function capture(still: Still, fixture: string) {
  const configHome = await mkdtemp(path.join(os.tmpdir(), "stage-still-config-"));
  await mkdir(path.join(configHome, "stage"), { recursive: true });
  const wanted = { ...still.config, theme: THEME };
  // Through the app's own nesting, and read back — a field the schema renamed
  // must fail here rather than capture stage's defaults.
  await writeFile(
    path.join(configHome, "stage", "config.json"),
    `${JSON.stringify(toConfigFile(wanted), null, 2)}\n`,
  );
  const previous = process.env["XDG_CONFIG_HOME"];
  process.env["XDG_CONFIG_HOME"] = configHome;
  const seen = await loadConfig();
  if (previous === undefined) {
    delete process.env["XDG_CONFIG_HOME"];
  } else {
    process.env["XDG_CONFIG_HOME"] = previous;
  }
  for (const [field, value] of Object.entries(wanted)) {
    if (JSON.stringify((seen as Record<string, unknown>)[field]) !== JSON.stringify(value)) {
      throw new Error(`config field "${field}" did not survive the round trip — schema drift`);
    }
  }

  const session = await Session.start(`still-${still.id}`, {
    cols: still.cols,
    rows: still.rows,
    cwd: fixture,
    command: ["bun", ENTRY],
    env: { XDG_CONFIG_HOME: configHome, COLORTERM: "truecolor", TERM: "xterm-256color" },
  });
  try {
    await session.wait("Files");
    await Bun.sleep(1500);
    for (const step of still.setup) {
      await session.send(step.keys);
      if (step.waitFor) {
        await session.wait(step.waitFor);
      }
      await Bun.sleep(step.settleMs ?? 300);
    }
    // These ship publicly and the app prints absolute paths.
    const screen = await session.text();
    for (const secret of [fixture, os.tmpdir(), os.homedir()]) {
      if (screen.includes(secret)) {
        throw new Error(`${still.id} put a local path (${secret}) on screen`);
      }
    }
    await mkdir(OUT_DIR, { recursive: true });
    await Bun.spawn(
      [TERMCTRL, "save", `still-${still.id}`, "--format", "png", "--out", path.join(OUT_DIR, still.id)],
      { env: { ...process.env, TERMCTRL_RUNTIME_DIR: "/tmp/stage-mockups" } },
    ).exited;
    const out = path.join(OUT_DIR, `${still.id}.png`);
    if (still.crop) {
      // The saved image is the whole screen; cell width is its width over the
      // column count, so the crop is expressed in COLUMNS and converted here.
      const probe = Bun.spawn(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width",
          "-of", "csv=p=0", out],
        { stdout: "pipe" },
      );
      const [, width] = await Promise.all([probe.exited, new Response(probe.stdout).text()]);
      const cell = Number(width.trim()) / still.cols;
      const x = Math.round(still.crop.fromCol * cell);
      const w = Math.round(still.crop.cols * cell);
      const cropped = `${out}.crop.png`;
      await Bun.spawn(["ffmpeg", "-v", "error", "-y", "-i", out, "-vf", `crop=${w}:ih:${x}:0`, cropped]).exited;
      await rm(out, { force: true });
      await Bun.spawn(["mv", cropped, out]).exited;
    }
    const bytes = (await Bun.file(out).stat()).size;
    console.log(`  ${still.id.padEnd(14)} ${(bytes / 1024).toFixed(0).padStart(4)} KB`);
  } finally {
    await session.stop().catch(() => {});
    await rm(configHome, { recursive: true, force: true });
  }
}

const only = process.argv.slice(2).filter((arg) => !arg.startsWith("-"));
const wanted = only.length ? STILLS.filter((s) => only.includes(s.id)) : STILLS;
const fixture = path.join(os.tmpdir(), "stage-stills-fixture");
await rm(fixture, { recursive: true, force: true });
await mkdir(fixture, { recursive: true });
await seedFixture(fixture);
for (const still of wanted) {
  await capture(still, fixture);
}
await rm(fixture, { recursive: true, force: true });
await Session.stopAll("still-");
