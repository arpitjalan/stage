#!/usr/bin/env bun
/**
 * Regenerate every landing-page mockup from the real TUI.
 *
 *   bun run mockups          # from apps/website
 *   bun run mockups -- hero  # one shot
 *   bun run mockups -- --debug hero   # also print the plain-text screen
 *
 * Requires apps/tui's dependencies (`bun install --cwd apps/tui`) — the capture
 * runs the actual app under a pseudo-terminal and reads the cells it paints.
 */

import crypto from "node:crypto";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig, toConfigFile } from "../../../tui/src/core/config";
import { pendingWelcome } from "../../../tui/src/onboarding";
import { VERSION } from "../../../tui/src/version";
import { seedFixture } from "./fixture";
import { renderShot, unmappedGeometry, type FrameSpec } from "./render";
import { SHOTS, THEMES, type Shot, type Step } from "./shots";
import { Session } from "./termctrl";

const REPO_ROOT = path.resolve(import.meta.dir, "../../../..");
const OUT_DIR = path.join(REPO_ROOT, "apps/website/src/generated/mockups");
const ENTRY = path.join(REPO_ROOT, "apps/tui/src/main.tsx");

const argv = process.argv.slice(2);
const debug = argv.includes("--debug");
const only = argv.filter((arg) => !arg.startsWith("-"));

/**
 * Config + trust for one shot/theme. Written once; the fixture is re-seeded per
 * boot (the shots drive real mutations, so a shared index would hand the next
 * boot the previous one's staged files).
 */
async function prepareEnv(shot: Shot, theme: { id: string; theme: string }, fixture: string) {
  const configHome = await mkdtemp(path.join(os.tmpdir(), "stage-mockup-config-"));
  await mkdir(path.join(configHome, "stage"), { recursive: true });
  const wanted = { ...shot.config, theme: theme.theme };
  await writeFile(
    path.join(configHome, "stage", "config.json"),
    // Through the app's OWN nesting (toConfigFile), never hand-spelled.
    `${JSON.stringify(toConfigFile(wanted), null, 2)}\n`,
  );
  // Every shot boots into a FRESH config home, which is a first run: the
  // welcome opens over the app and swallows the first keypress, so a shot whose
  // setup begins with a key captured the welcome instead of what it asked for.
  // Stamped the way markWelcomeSeen stamps it — the same one-time-prompt
  // problem the trust pre-grant below solves.
  await writeFile(
    path.join(configHome, "stage", "state.json"),
    `${JSON.stringify({ welcomeVersion: VERSION, onboarded: true }, null, 2)}\n`,
  );

  // Then READ it back with the app's own loader and check every field arrived.
  // A config the app cannot understand is not an error — it is ignored, so the
  // capture keeps succeeding while showing stage's defaults. That is exactly
  // what happened when the file schema went nested and this writer stayed flat:
  // every light shot rendered dark and every split diff rendered stacked, and
  // the generator reported success.
  const previousHome = process.env["XDG_CONFIG_HOME"];
  process.env["XDG_CONFIG_HOME"] = configHome;
  const seen = await loadConfig();
  // The welcome is a MODAL, so a shot that hit it would fail late and puzzling
  // (a wait timing out on text the app never painted). Ask the app's own gate.
  const welcomePending = await pendingWelcome();
  if (previousHome === undefined) {
    delete process.env["XDG_CONFIG_HOME"];
  } else {
    process.env["XDG_CONFIG_HOME"] = previousHome;
  }
  if (welcomePending) {
    throw new Error(
      `${shot.id}/${theme.id}: the first-run welcome is still pending — every shot would capture it, and any shot driving keys would swallow the first one`,
    );
  }
  for (const [field, value] of Object.entries(wanted)) {
    const got = (seen as Record<string, unknown>)[field];
    if (got !== value) {
      throw new Error(
        `${shot.id}/${theme.id}: config.${field} was written as ${JSON.stringify(value)} but the app reads ${JSON.stringify(got)} — the file schema and this writer have drifted`,
      );
    }
  }

  // Pre-grant language-server trust (lsp/trust.ts keys it by repo-root hash), so
  // a code-nav shot captures the hover instead of the one-time trust prompt.
  const cacheHome = await mkdtemp(path.join(os.tmpdir(), "stage-mockup-cache-"));
  if (shot.trustServers?.length) {
    const key = crypto.createHash("sha256").update(fixture).digest("hex").slice(0, 16);
    await mkdir(path.join(cacheHome, "stage", "trust"), { recursive: true });
    await writeFile(path.join(cacheHome, "stage", "trust", key), JSON.stringify(shot.trustServers));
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
 * Restore the fixture to its pristine state.
 *
 * Seeding runs ~15 git commands (measured 349ms); copying a pre-seeded template
 * is 55ms, and every shot reboots the app once. The template holds the parent
 * directory so the bare remote comes along with it.
 */
async function restoreFixture(fixture: string) {
  const parent = path.dirname(fixture);
  const template = `${parent}-template`;
  if (!existsSync(template)) {
    await seedFixture(fixture);
    await cp(parent, template, { recursive: true });
    return;
  }
  await rm(parent, { recursive: true, force: true });
  await cp(template, parent, { recursive: true });
}

/** A freshly seeded fixture and a booted app, settled past first paint. */
async function bootApp(
  shot: Shot,
  theme: { id: string; theme: string },
  fixture: string,
  env: { configHome: string; cacheHome: string },
) {
  await restoreFixture(fixture);
  const session = await Session.start(`mockup-${shot.id}-${theme.id}`, {
    cols: shot.cols,
    rows: shot.rows,
    cwd: fixture,
    command: ["bun", ENTRY],
    env: {
      XDG_CONFIG_HOME: env.configHome,
      XDG_CACHE_HOME: env.cacheHome,
      // The capture must not depend on a machine's terminal palette probe.
      COLORTERM: "truecolor",
      TERM: "xterm-256color",
    },
  });
  await session.wait("Files");
  // The first paint can precede syntax highlighting (it resolves async in the
  // vendored renderer), so settle before any dump or the frame ships plain text
  // where the app shows colour.
  await Bun.sleep(1200);
  return session;
}

/** Guard: these fragments ship publicly, and the app prints absolute paths. */
function assertNoLeaks(html: string, fixture: string, what: string) {
  for (const secret of [fixture, os.tmpdir(), os.homedir()]) {
    if (html.includes(secret)) {
      throw new Error(`${what} leaked a local path (${secret}) into the capture — retarget the step`);
    }
  }
  return html;
}

async function captureShot(shot: Shot, theme: { id: string; theme: string }, fixture: string) {
  const env = await prepareEnv(shot, theme, fixture);
  const session = await bootApp(shot, theme, fixture, env);

  const frames: FrameSpec[] = [];
  try {
    const runStep = async (step: Step, collect: boolean) => {
      await session.send(step.keys);
      if (step.waitFor) {
        await session.wait(step.waitFor);
      }
      await Bun.sleep(step.settleMs ?? 650);
      if (collect) {
        frames.push({ screen: await session.screen() });
      }
    };

    for (const step of shot.setup ?? []) {
      await runStep(step, false);
    }
    for (const step of shot.steps ?? [{ keys: [], label: shot.id }]) {
      await runStep(step, true);
    }

    if (debug) {
      console.log(`\n--- ${shot.id} / ${theme.id} ---\n${await session.text()}`);
    }
  } finally {
    await session.stop().catch(() => {});
    await env.cleanup();
  }

  const unmapped = [...new Set(frames.flatMap((frame) => unmappedGeometry(frame.screen)))];
  if (unmapped.length) {
    console.warn(
      `  ⚠ ${shot.id}/${theme.id} uses ${unmapped.join(" ")} — box-drawing glyphs the browser will NOT join.\n` +
        `    Add them to GEOMETRY in render.ts with matching .tm-g-* rules in TermMockup.astro.`,
    );
  }

  return assertNoLeaks(
    renderShot({
      id: `${shot.id}-${theme.id}`,
      frames,
      crop: shot.crop,
      note: `${shot.note} theme ${theme.theme}, ${shot.cols}x${shot.rows}.`,
    }),
    fixture,
    `shot ${shot.id}/${theme.id}`,
  );
}

const fixtureRoot = path.join(await mkdtemp(path.join(os.tmpdir(), "stage-mockup-repo-")), "repo");
await mkdir(OUT_DIR, { recursive: true });

const selected = only.length ? SHOTS.filter((shot) => only.includes(shot.id)) : SHOTS;
if (!selected.length) {
  console.error(
    `no shot matches ${only.join(", ")}; known: ${SHOTS.map((shot) => shot.id).join(", ")}`,
  );
  process.exit(1);
}

const report = async (file: string, html: string, started: number) => {
  await writeFile(file, html);
  const seconds = ((Bun.nanoseconds() - started) / 1e9).toFixed(1);
  console.log(
    `${path.relative(REPO_ROOT, file)}  ${(html.length / 1024).toFixed(1)} KiB  ${seconds}s`,
  );
};

for (const shot of selected) {
  for (const theme of THEMES) {
    const started = Bun.nanoseconds();
    const html = await captureShot(shot, theme, fixtureRoot);
    await report(path.join(OUT_DIR, `${shot.id}.${theme.id}.html`), html, started);
  }
}

const strays = await Session.stopAll();
if (strays > 0) {
  console.log(`  swept ${strays} leftover session${strays === 1 ? "" : "s"}`);
}
await rm(path.dirname(fixtureRoot), { recursive: true, force: true });
await rm(`${path.dirname(fixtureRoot)}-template`, { recursive: true, force: true });
