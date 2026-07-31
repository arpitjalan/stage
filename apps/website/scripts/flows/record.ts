#!/usr/bin/env bun
/**
 * Record a flow against the REAL binary and export it as video with burned-in
 * keycaps.
 *
 *   bun run flows                 # every flow
 *   bun run flows -- staging      # one
 *   bun run flows -- staging --keep   # keep the timeline and segments
 *
 * Requires apps/tui's dependencies, ffmpeg, and a Chrome/Chromium for the
 * overlay strip. Same contract as the stills: the keys are the specification,
 * so a flow that cannot be driven by keys cannot be recorded.
 *
 * Each labelled beat becomes its OWN segment, overlaid and then concatenated.
 * The alternative — one export plus timed overlays — needs marker times to map
 * onto video time, and they do not: an export without an edit plan came out
 * 6.10s against markers ending at 6.85s. Per-segment, a keycap spans exactly
 * its own clip by construction and no timing math can drift.
 */

import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { loadConfig, toConfigFile } from "../../../tui/src/core/config";
import { seedFixture } from "../mockups/fixture";
import { Session, exportVideo, recordingMarkers, recordingScreenAt } from "../mockups/termctrl";
import { FLOWS, SLOW, type Beat, type Flow } from "./flows";
import { capsForBeat } from "./keycaps";
import { renderOverlay } from "./overlay";

const REPO_ROOT = path.resolve(import.meta.dir, "../../../..");
const ENTRY = path.join(REPO_ROOT, "apps/tui/src/main.tsx");
const OUT_DIR = path.join(REPO_ROOT, "apps/website/public/flows");
const WORK_DIR = path.join(os.tmpdir(), "stage-flow-recordings");

const argv = process.argv.slice(2);
const keep = argv.includes("--keep");
const only = argv.filter((arg) => !arg.startsWith("-"));

/**
 * The theme is baked into a recording, so this is a decision, not a default: the
 * flows ship dark and the page keeps a theme-aware still as the poster. Matches
 * the stills' dark theme (mockups/shots.ts) — a video in a different palette
 * from the still above it reads as a different application.
 */
const THEME = "vitesse-dark";

/**
 * Still time at the very start, in PLAYED milliseconds.
 *
 * Without it the video opens on the first keypress and the viewer never sees
 * the state it acted on. Recorded time is scaled by the clip's speed on the way
 * out (measured: half speed doubles a clip's duration), so the recorded idle is
 * `played × speed` — asking for played time here keeps the number meaning what
 * it says when the pace is retuned.
 */
const LEAD_IN_MS = 500;

/**
 * How long every clip lingers on its result, in PLAYED milliseconds.
 *
 * Export TRIMS a clip at its last frame change, so the settle after a keypress —
 * which is what gives the app time to react — contributes nothing to what the
 * viewer sees. Measured: a 1237ms span exported as 0.15s. Time on screen has to
 * be bought explicitly with a hold, which is added after the speed scaling, so
 * this is already in played milliseconds.
 */
const CLIP_HOLD_MS = 850;

/**
 * Device-pixel multiplier for the export.
 *
 * 1 was too soft: a 936px-wide capture displayed at ~640 CSS px needs ~1280
 * device pixels on a HiDPI screen, so the browser was UPSCALING it. 2 renders
 * above display density and downscales, which is what keeps terminal text
 * crisp — it is the cost of the file size, and worth it for a page whose whole
 * subject is legible code.
 */
const PIXEL_RATIO = 2;

/** Height of the burned-in strip, in LOGICAL pixels (scaled by PIXEL_RATIO). */
const OVERLAY_HEIGHT = 96;
/** Breathing room between the strip and the rows it clears. */
const OVERLAY_PAD = 14;

async function ffmpeg(args: string[]) {
  const proc = Bun.spawn(["ffmpeg", "-hide_banner", "-v", "error", "-y", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  if (code !== 0) {
    throw new Error(`ffmpeg ${args.join(" ")} failed:\n${stderr}`);
  }
}

async function videoSize(file: string) {
  const proc = Bun.spawn(
    ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height",
      "-of", "csv=p=0", file],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [, out] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
  const [width, height] = out.trim().split(",").map(Number);
  return { width: width!, height: height! };
}

async function prepareEnv(flow: Flow, fixture: string) {
  const configHome = await mkdtemp(path.join(os.tmpdir(), "stage-flow-config-"));
  const cacheHome = await mkdtemp(path.join(os.tmpdir(), "stage-flow-cache-"));
  // Pre-grant language-server trust (lsp/trust.ts keys it by repo-root hash), so
  // a code-nav flow records the jump instead of the one-time trust prompt.
  if (flow.trustServers?.length) {
    const key = createHash("sha256").update(fixture).digest("hex").slice(0, 16);
    await mkdir(path.join(cacheHome, "stage", "trust"), { recursive: true });
    await writeFile(path.join(cacheHome, "stage", "trust", key), JSON.stringify(flow.trustServers));
  }
  await mkdir(path.join(configHome, "stage"), { recursive: true });
  const wanted = { ...flow.config, theme: THEME };
  await writeFile(
    path.join(configHome, "stage", "config.json"),
    // Through the app's OWN nesting, never hand-spelled — a field renamed in
    // the schema must fail here rather than silently record stage's defaults.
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
  return {
    configHome,
    cacheHome,
    cleanup: () =>
      Promise.all([
        rm(configHome, { recursive: true, force: true }),
        rm(cacheHome, { recursive: true, force: true }),
      ]),
  };
}

/**
 * Guard: these videos ship publicly and the app prints absolute paths.
 *
 * capture.ts checks its HTML for the same thing; a video needs it because once
 * a path is in the frames it is pixels — ungreppable, and only removable by
 * re-recording. An LSP hover over a module specifier is the known way this
 * happens (see the mockups README).
 *
 * Runs after the session stops, by REPLAYING the recording at intervals through
 * termctrl's own renderer. Two rejected alternatives, both of which looked like
 * they worked:
 *
 * - grepping the .termctrl file: it is JSON with encoded payloads, so `patch.ts`
 *   and `Explorer` both matched ZERO times while plainly on screen. A guard that
 *   cannot fail is worse than none.
 * - polling the live screen between beats: correct, but each `show` round trip
 *   landed inside a clip's span and was then played back at half speed.
 */
const LEAK_SAMPLE_MS = 400;

async function assertNoLeaks(recording: string, fixture: string, flowId: string) {
  const markers = await recordingMarkers(recording);
  const last = markers.reduce((max, [, ms]) => Math.max(max, ms), 0);
  const secrets = [fixture, os.tmpdir(), os.homedir()];
  for (let ms = 0; ms <= last; ms += LEAK_SAMPLE_MS) {
    const screen = await recordingScreenAt(recording, ms);
    for (const secret of secrets) {
      if (screen.includes(secret)) {
        throw new Error(
          `${flowId} put a local path (${secret}) on screen at ${ms}ms — retarget the beat`,
        );
      }
    }
  }
}

async function play(session: Session, beat: Beat) {
  await session.send(beat.keys);
  if (beat.waitFor) {
    await session.wait(beat.waitFor);
  }
  if (beat.settleMs) {
    await Bun.sleep(beat.settleMs);
  }
}

/** One clip per LABELLED beat, running to the next labelled beat's mark. */
function clipsOf(flow: Flow) {
  const marked = flow.beats.map((beat, index) => ({ beat, mark: `b${index}` }));
  return marked.flatMap(({ beat, mark }, index) => {
    if (!beat.label) {
      return [];
    }
    const next = marked.findIndex((entry, j) => j > index && entry.beat.label);
    const end = next === -1 ? "end" : marked[next]!.mark;
    const lastInClip = (next === -1 ? marked.length : next) - 1;
    return [
      {
        from: mark,
        to: end,
        caps: capsForBeat(beat.keys),
        label: beat.label,
        holdMs: marked[lastInClip]?.beat.holdMs,
      },
    ];
  });
}

async function record(flow: Flow) {
  const started = Date.now();
  const work = path.join(WORK_DIR, flow.id);
  await rm(work, { recursive: true, force: true });
  await mkdir(work, { recursive: true });

  const fixture = path.join(work, "fixture");
  await mkdir(fixture, { recursive: true });
  await (flow.seed ?? seedFixture)(fixture);

  const env = await prepareEnv(flow, fixture);
  const recording = path.join(work, `${flow.id}.termctrl`);

  const session = await Session.start(`flow-${flow.id}`, {
    cols: flow.cols,
    rows: flow.rows,
    cwd: fixture,
    command: ["bun", ENTRY],
    env: {
      XDG_CONFIG_HOME: env.configHome,
      XDG_CACHE_HOME: env.cacheHome,
      COLORTERM: "truecolor",
      TERM: "xterm-256color",
    },
    record: recording,
  });

  try {
    await session.wait("Files");
    // First paint can precede syntax highlighting (it resolves async in the
    // vendored renderer); recording it would open on a plain-text flash.
    await Bun.sleep(1500);
    for (const beat of flow.setup ?? []) {
      await play(session, beat);
    }
    for (const [index, beat] of flow.beats.entries()) {
      await session.mark(`b${index}`);
      if (index === 0) {
        // Inside the first clip, so its keycap is already up while the untouched
        // screen is still on — the keycap reads as "about to press", not "just
        // pressed something you missed".
        await Bun.sleep(Math.round(LEAD_IN_MS * (flow.speed ?? SLOW)));
      }
      await play(session, beat);
    }
    await session.mark("end");
    await Bun.sleep(400);
  } finally {
    await session.stop().catch(() => {});
    await env.cleanup();
  }

  await assertNoLeaks(recording, fixture, flow.id);

  const clips = clipsOf(flow);
  const segments: string[] = [];

  for (const [index, clip] of clips.entries()) {
    const plan = path.join(work, `clip-${index}.json`);
    await writeFile(
      plan,
      `${JSON.stringify(
        {
          clips: [
            {
              from: clip.from,
              to: clip.to,
              speed: flow.speed ?? SLOW,
              hold_ms: clip.holdMs ?? CLIP_HOLD_MS,
            },
          ],
        },
        null,
        2,
      )}\n`,
    );
    const raw = path.join(work, `clip-${index}.mp4`);
    await exportVideo({
      recording,
      out: raw,
      edit: plan,
      fps: 20,
      pixelRatio: PIXEL_RATIO,
      tailMs: 0,
    });

    const { width, height } = await videoSize(raw);
    const strip = path.join(work, `strip-${index}.png`);
    await renderOverlay({
      caps: clip.caps,
      label: clip.label,
      width,
      height: OVERLAY_HEIGHT * PIXEL_RATIO,
      out: strip,
      scale: PIXEL_RATIO,
    });

    // Clear whole terminal ROWS rather than a fixed pixel gap: what must stay
    // visible is the app's own bottom rows, and their height depends on the
    // flow's row count.
    const cellHeight = height / flow.rows;
    const clearance = Math.round((flow.overlayClearRows ?? 1) * cellHeight + OVERLAY_PAD * PIXEL_RATIO);

    const capped = path.join(work, `seg-${index}.mp4`);
    await ffmpeg([
      "-i", raw,
      "-i", strip,
      "-filter_complex",
      `[0:v][1:v]overlay=x=0:y=${height - OVERLAY_HEIGHT * PIXEL_RATIO - clearance}:format=auto`,
      // Every segment must share an encoder configuration or the concat
      // demuxer refuses to stream-copy them together.
      // Screen content, not camera: crisp glyph edges matter more than motion
      // fidelity, so a low CRF and a slow preset. `veryfast` at 23 smeared text.
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "slow", "-crf", "18",
      capped,
    ]);
    segments.push(capped);
  }

  const list = path.join(work, "segments.txt");
  await writeFile(list, segments.map((file) => `file '${file}'\n`).join(""));

  await mkdir(OUT_DIR, { recursive: true });
  const out = path.join(OUT_DIR, `${flow.id}.mp4`);
  await ffmpeg(["-f", "concat", "-safe", "0", "-i", list, "-c", "copy", out]);

  // A poster frame. Without one the page shows a black rectangle until the
  // visitor presses play: `preload="metadata"` fetches the duration and paints
  // nothing. Taken after the lead-in, so the poster is the app at rest rather
  // than a blank terminal mid-boot.
  await ffmpeg(["-i", out, "-ss", "0.4", "-frames:v", "1", "-q:v", "3",
    path.join(OUT_DIR, `${flow.id}.jpg`)]);

  if (!keep) {
    await rm(work, { recursive: true, force: true });
  } else {
    await rm(fixture, { recursive: true, force: true });
  }

  const bytes = (await Bun.file(out).stat()).size;
  console.log(
    `  ${flow.id.padEnd(12)} ${clips.length} clips  ${(bytes / 1024).toFixed(0).padStart(5)} KB   ${((Date.now() - started) / 1000).toFixed(1)}s`,
  );
}

await mkdir(WORK_DIR, { recursive: true });
const wanted = only.length ? FLOWS.filter((flow) => only.includes(flow.id)) : FLOWS;
if (wanted.length === 0) {
  console.error(`no flow matched ${only.join(", ")} — have: ${FLOWS.map((f) => f.id).join(", ")}`);
  process.exit(1);
}
for (const flow of wanted) {
  await record(flow);
}
await Session.stopAll("flow-");
