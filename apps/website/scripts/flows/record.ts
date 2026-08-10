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
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { loadConfig, toConfigFile } from "../../../tui/src/core/config";
import { pendingWelcome } from "../../../tui/src/onboarding";
import { VERSION } from "../../../tui/src/version";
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
const THEME = "github-dark-high-contrast";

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

/**
 * Host variables scrubbed from every recording.
 *
 * stage decides whether to offer the review hand-off by reading these, and the
 * recorder inherits the operator's shell — which is usually itself inside a
 * multiplexer. Without this, a recorded `s` sends a real review into the
 * operator's own live pane. Measured: a recorded process saw 6 HERDR variables.
 *
 * A flow that WANTS a host starts its own session and sets them itself.
 */
const HOST_VARS = [
  "HERDR_ENV",
  "HERDR_PANE_ID",
  "HERDR_SOCKET_PATH",
  "HERDR_STARTUP_CWD",
  "HERDR_TAB_ID",
  "HERDR_WORKSPACE_ID",
  "CMUX_SOCKET_PATH",
  "CMUX_SURFACE_ID",
];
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
  // A fresh config home is a FIRST RUN: the welcome opens over the app and
  // swallows the first keypress, so a flow that begins with one records the
  // welcome instead of what it asked for. Stamped the way markWelcomeSeen
  // stamps it — the same one-time-prompt problem the trust pre-grant above
  // solves, and the same fix the mockup capture carries.
  await writeFile(
    path.join(configHome, "stage", "state.json"),
    `${JSON.stringify({ welcomeVersion: VERSION, onboarded: true }, null, 2)}\n`,
  );
  const previous = process.env["XDG_CONFIG_HOME"];
  process.env["XDG_CONFIG_HOME"] = configHome;
  const seen = await loadConfig();
  // Asked of the app's own gate, so this fails HERE rather than as a wait
  // timing out on text the app never painted.
  const welcomePending = await pendingWelcome();
  if (previous === undefined) {
    delete process.env["XDG_CONFIG_HOME"];
  } else {
    process.env["XDG_CONFIG_HOME"] = previous;
  }
  if (welcomePending) {
    throw new Error(
      "the first-run welcome is still pending — every flow would record it, and any flow driving keys would swallow the first one",
    );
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
 * Scoped to what SHIPS: from the first beat marker to the end. Setup is driven
 * off camera and never reaches a clip — and setup is where an agent prints its
 * own first-run banner, working directory included. A path still on screen when
 * the first clip opens is caught, which is the case that matters.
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

/** The capture's pty read size. A read of exactly this many bytes means the
 *  buffer filled, so bytes were still pending when it returned. */
const READ_BUFFER_BYTES = 1024;

/**
 * Give every write of one repaint the timestamp of its first byte.
 *
 * The capture reads the pty 1024 bytes at a time and stamps each read with the
 * time it happened, roughly 17ms apart. A repaint larger than that buffer is
 * therefore RECORDED as a sequence of paints the app never performed: opening
 * the settings modal writes ~17 KiB, which arrived over 17 reads and replayed
 * as a modal growing for 235ms — 470ms once SLOW halves the rate — with the
 * diff behind it visible through the rows that had not been written yet.
 *
 * A full buffer is the signal, not a time window: it says the writer had more
 * ready, so the read that follows continues the same burst and belongs at the
 * same instant. A short read ends the burst. Anything the app genuinely paused
 * between (a spinner, a settle) ends with a short read and keeps its timing.
 */
function coalesceBufferedReads(recording: string) {
  const lines = readFileSync(recording, "utf8").split("\n").filter(Boolean);
  let burstStart: number | null = null;
  let moved = 0;
  const out = lines.map((line) => {
    const record = JSON.parse(line) as { type?: string; at_ms?: number; bytes?: number[] };
    if (record.type !== "output" || record.bytes === undefined || record.at_ms === undefined) {
      return line;
    }
    const full = record.bytes.length === READ_BUFFER_BYTES;
    if (burstStart === null) {
      // The burst is only worth rewriting if this read did not end it.
      burstStart = full ? record.at_ms : null;
      return line;
    }
    const stamped = { ...record, at_ms: burstStart };
    moved += 1;
    if (!full) {
      burstStart = null;
    }
    return JSON.stringify(stamped);
  });
  if (moved > 0) {
    writeFileSync(recording, `${out.join("\n")}\n`);
  }
  return moved;
}

async function assertNoLeaks(recording: string, fixture: string, flowId: string) {
  const markers = await recordingMarkers(recording);
  const last = markers.reduce((max, [, ms]) => Math.max(max, ms), 0);
  const first = markers.find(([name]) => name === "b0")?.[1] ?? 0;
  const secrets = [fixture, os.tmpdir(), os.homedir()];
  for (let ms = first; ms <= last; ms += LEAK_SAMPLE_MS) {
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

/** Run a herdr CLI command against ONE session's socket. */
async function herdr(socket: string, args: string[]) {
  const proc = Bun.spawn(["herdr", ...args], {
    env: { ...process.env, HERDR_SOCKET_PATH: socket },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (code !== 0) {
    throw new Error(`herdr ${args.join(" ")} failed:\n${err || out}`);
  }
  return out.trim();
}

const sessionSocket = (name: string) =>
  path.join(os.homedir(), ".config", "herdr", "sessions", name, "herdr.sock");

/**
 * Put an agent in one pane and stage in the other.
 *
 * `--current` is unusable here: it resolves from HERDR_PANE_ID, which the
 * recording scrubs, so every pane is named explicitly. Typing goes to whichever
 * pane holds focus, so focus is set before each command.
 */
/**
 * herdr keeps its sessions under XDG_CONFIG_HOME and cannot start from a virgin
 * one, so the herdr process keeps the real configuration. stage gets the
 * capture's configuration on its own command line instead — which is also the
 * only way to reach it, since the pane inherits herdr's environment.
 */
async function arrangeHost(
  session: Session,
  flow: Flow,
  fixture: string,
  env: { configHome: string; cacheHome: string },
  binDir: string,
) {
  const host = flow.host!;
  const socket = sessionSocket(host.session);
  const panes = async () => JSON.parse(await herdr(socket, ["pane", "list"])).result.panes;

  // herdr writes its socket after it starts, so the first CLI call has to wait
  // for it. `Bun.file().exists()` answers false for a unix socket — it is not a
  // regular file — so this asks the filesystem directly.
  for (let i = 0; ; i++) {
    if (existsSync(socket)) {
      break;
    }
    if (i === 60) {
      throw new Error(`herdr session ${host.session} never opened ${socket}`);
    }
    await Bun.sleep(500);
  }
  await Bun.sleep(2000);

  const [first] = await panes();
  // The SPLIT pane is where stage goes: it can be given the capture's cwd and
  // environment at creation, which the original pane cannot. `--ratio` hands it
  // the larger share, because it has to stay readable at video width — the
  // agent only needs room to show the review arriving.
  await herdr(socket, [
    "pane", "split", first.pane_id,
    "--direction", "right",
    // `--ratio` sizes the ORIGINAL pane, so this leaves the split (stage's)
    // pane the larger share. At 0.62 stage got ~57 columns and rendered
    // nothing: below MIN_TERMINAL_WIDTH it has nothing to draw.
    "--ratio", "0.38",
    "--focus",
    "--cwd", fixture,
    "--env", `PATH=${binDir}:${process.env["PATH"] ?? ""}`,
    "--env", `XDG_CONFIG_HOME=${env.configHome}`,
    "--env", `XDG_CACHE_HOME=${env.cacheHome}`,
  ]);
  await Bun.sleep(2500);
  const both = await panes();
  const agentPane = first.pane_id;
  const stagePane = both.find((p: { pane_id: string }) => p.pane_id !== agentPane)!.pane_id;

  // The split focused the new pane (stage's); the agent is its left neighbour.
  await herdr(socket, ["pane", "focus", "--pane", stagePane, "--direction", "left"]);
  await Bun.sleep(1200);
  await session.send([`text:${host.agent}`]);
  await session.send(["enter"]);
  // An agent asks about a directory it has not seen before. The answer is off
  // camera, but an unanswered prompt means no agent and no target for the send.
  await Bun.sleep(6000);
  await session.send(["enter"]);
  for (let i = 0; i < 24; i++) {
    await Bun.sleep(5000);
    const agents = JSON.parse(await herdr(socket, ["agent", "list"])).result?.agents ?? [];
    if (agents.length > 0) {
      break;
    }
    if (i === 23) {
      throw new Error(`${host.agent} never registered with herdr — no target for the send`);
    }
  }

  // Let the agent finish drawing before the clips begin: a send into a booting
  // agent has nothing to land in.
  await Bun.sleep(6000);

  // `pane focus` moves to a NEIGHBOR by direction — it takes no target id.
  await herdr(socket, ["pane", "focus", "--pane", agentPane, "--direction", "right"]);
  await Bun.sleep(1200);
  // The launcher holds the cd and the capture environment, so the pane's own
  // PATH does not matter. This line is typed during SETUP, which no clip
  // covers — the leak check starts at the first beat for exactly this reason.
  await session.send(["text:stagedemo"]);
  await session.send(["enter"]);
  await session.wait("Files", 60_000);
  await Bun.sleep(2500);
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

  const binDir = path.join(work, "bin");
  await mkdir(binDir, { recursive: true });
  const launcher = path.join(binDir, "stagedemo");
  await writeFile(
    launcher,
    // The left pane was created with the session, before the capture
    // environment existed, so the launcher carries it.
    `#!/bin/sh\ncd ${JSON.stringify(fixture)}\n` +
      `export XDG_CONFIG_HOME=${JSON.stringify(env.configHome)}\n` +
      `export XDG_CACHE_HOME=${JSON.stringify(env.cacheHome)}\n` +
      `exec bun ${JSON.stringify(ENTRY)}\n`,
    { mode: 0o755 },
  );
  const recording = path.join(work, `${flow.id}.termctrl`);

  const session = await Session.start(`flow-${flow.id}`, {
    cols: flow.cols,
    rows: flow.rows,
    cwd: fixture,
    command: flow.host ? ["herdr", "--session", flow.host.session] : ["bun", ENTRY],
    env: flow.host
      ? {
          COLORTERM: "truecolor",
          TERM: "xterm-256color",
          // Demo mode for the agent in the neighbouring pane: it hides the
          // account email and the organization name from its header, and skips
          // onboarding. Without it the welcome banner puts the operator's
          // identity into a public video.
          IS_DEMO: "1",
        }
      : {
          XDG_CONFIG_HOME: env.configHome,
          XDG_CACHE_HOME: env.cacheHome,
          COLORTERM: "truecolor",
          TERM: "xterm-256color",
        },
    unsetEnv: HOST_VARS,
    record: recording,
  });

  try {
    if (flow.host) {
      await arrangeHost(session, flow, fixture, env, binDir);
    } else {
      await session.wait("Files");
    }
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
    if (flow.host) {
      // Never leave a session behind: it holds a live agent process.
      await Bun.spawn(["herdr", "session", "stop", flow.host.session]).exited;
      await Bun.sleep(1500);
      await Bun.spawn(["herdr", "session", "delete", flow.host.session]).exited;
    }
    await env.cleanup();
  }

  await assertNoLeaks(recording, fixture, flow.id);
  coalesceBufferedReads(recording);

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
