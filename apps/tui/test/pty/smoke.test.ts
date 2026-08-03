/**
 * True-PTY smoke tests via @kitlangton/terminal-control (anomalyco — OpenTUI's
 * org): the COMPILED BINARY (same flags as `bun run build`) runs as a real
 * process in a real pseudo-terminal, so this layer guards the shipped artifact
 * — bundling, main.tsx bootstrap, raw mode, alternate-screen lifecycle, and
 * process teardown. Behavior coverage lives in test/app.test.tsx /
 * flows.test.tsx; keep this suite thin.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TerminalControl, type Session } from "@kitlangton/terminal-control";
import { createFixtureRepo, seedBasicRepo, seedCommit, type FixtureRepo } from "../fixtures";
import { VERSION } from "../../src/version";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const ENTRYPOINT = path.join(REPO_ROOT, "src/main.tsx");
const BUN = process.execPath;

let driver: TerminalControl;
let binaryDir: string;
let binaryPath: string;

beforeAll(async () => {
  driver = await TerminalControl.make();
  // Compile into the OS temp dir so test runs never touch dist/.
  binaryDir = fs.mkdtempSync(path.join(os.tmpdir(), "stage-bin-"));
  binaryPath = path.join(binaryDir, "stage");
  const build = Bun.spawnSync(
    // Same flags as the package.json `build` script — this suite guards the
    // shipped artifact, so the two must not drift. (No --bytecode: measured
    // ~0 startup gain for +22 MB — parse time is a tiny slice of stage's boot.)
    // The worker entrypoint MUST ride along: the shipped binary embeds
    // grepWorker.js only when listed here, and its absence is a silent
    // degrade (grep dead, everything else green) — exactly what this suite
    // exists to catch.
    // FFF_LIBC is required on Linux: fff-bun's type:"file" embed of libfff_c.so
    // only resolves when the libc is a compile-time constant (see embedded.ts).
    // Without it the Linux binary ships with NO search engine — palette/grep
    // degrade silently and this suite is the only guard. Harmless on macOS
    // (darwin branch ignores the define). All release runners are glibc.
    // Both NODE_ENV flags are load-bearing, and it takes both: --production
    // alone loses to an ambient NODE_ENV (bun test sets NODE_ENV=test, which
    // bakes "test" and still resolves dev React), and the define alone crashes
    // at boot (it moves resolution but not the JSX transform, and react's
    // jsx-dev-runtime production build exports `jsxDEV = void 0`). Without both,
    // the binary ships dev React, whose per-commit performance.measure() calls
    // accumulate in a timeline nothing clears.
    [
      BUN,
      "build",
      "--compile",
      "--minify",
      "--production",
      "--define",
      'process.env.NODE_ENV="production"',
      "--sourcemap",
      "--define",
      'FFF_LIBC="gnu"',
      ENTRYPOINT,
      // Absolute like ENTRYPOINT — mixing forms shifts bun's common-base and
      // the embedded worker path silently misses (grep dead, tests green).
      path.join(REPO_ROOT, "src/search/grepWorker.ts"),
      "--outfile",
      binaryPath,
    ],
    { cwd: REPO_ROOT, stderr: "pipe" },
  );
  if (build.exitCode !== 0) {
    throw new Error(`binary build failed: ${build.stderr.toString()}`);
  }
}, 30000);

afterAll(async () => {
  await driver.close();
  fs.rmSync(binaryDir, { recursive: true, force: true });
  fs.rmSync(CONFIG_HOME, { recursive: true, force: true });
});

/**
 * terminal-control 0.3.1 quirks under `bun test` (both verified empirically,
 * both fine under `bun run`): keyboard.type()/press() are silently dropped —
 * raw keyboard.write() works — and waitForExit can report "deadline" though
 * status() shows the exit. Hence sendRaw + waitForProcessExit below.
 */
async function sendRaw(session: Session, bytes: string) {
  await session.keyboard.write(new TextEncoder().encode(bytes));
}

/**
 * waitForText proves the app is RENDERING, not that its stdin reader/raw mode
 * is attached yet; input sent in that window is dropped. Give the input path
 * a moment to come up before the first keystroke.
 */
async function waitForInputReady(session: Session) {
  await session.screen.waitForIdle({ quietForMs: 400, timeoutMs: 8000 }).catch(() => {});
  await Bun.sleep(500);
}

async function waitForProcessExit(session: Session, timeoutMs: number) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const status = await session.status();
    if (status.state === "exited" && status.exit) {
      return status.exit;
    }
    await Bun.sleep(100);
  }
  throw new Error("process did not exit within the budget (terminal wedged?)");
}

/**
 * No agent host, ever. This file imports ../fixtures rather than ../harness, so
 * the harness's module-scope guard never runs here — and this layer launches the
 * COMPILED BINARY, which does run main.tsx and would otherwise inherit the
 * developer's live HERDR_/CMUX_ environment. A stray `s` there submits a fixture
 * review into their own agent session. scripts/test-parallel.sh exports the same
 * switch, but the documented single-file form (`bun test test/pty/smoke.test.ts`)
 * does not go through that script, so every launch sets it itself.
 */
// XDG_CONFIG_HOME rides along for the same class of reason: this layer runs
// main.tsx for real, and mounting the session RECORDS the fixture repo into
// state.json — the developer's own ~/.config/stage without a sandbox. It also
// keeps their config.json (theme, key overrides) out of these assertions.
const CONFIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "stage-pty-xdg-"));
// Onboarding is pre-answered: a fresh config home means a first run, and the
// welcome modal takes the FIRST keypress ("any key to start"), which this layer
// spends on ctrl+g. Seeded rather than dismissed per test — the ordering would
// otherwise decide which single test pays for it, since the first launch
// records the version for every launch after it.
fs.mkdirSync(path.join(CONFIG_HOME, "stage"), { recursive: true });
fs.writeFileSync(
  path.join(CONFIG_HOME, "stage", "state.json"),
  JSON.stringify({ welcomeVersion: VERSION, onboarded: true }),
);
const NO_HOST_ENV = { STAGE_NO_HOST: "1", XDG_CONFIG_HOME: CONFIG_HOME } as const;

async function launchStage(
  repo: FixtureRepo,
  options: { command?: [string, ...string[]]; env?: Record<string, string> } = {},
): Promise<Session> {
  return driver.launch({
    command: options.command ?? [binaryPath],
    cwd: repo.root,
    viewport: { cols: 120, rows: 34 },
    env: { ...NO_HOST_ENV, ...options.env },
  });
}

describe("stage in a real pseudo-terminal", () => {
  // Only the artifact records which React SHIPS — bun test loads the dev
  // reconciler through node_modules however the binary was built. Strings below
  // are unique to react-reconciler.production.js; booleans, not toContain,
  // which would print the whole ~100MB binary on failure.
  test("the shipped binary can reach PRODUCTION React, not only the dev build", () => {
    const bundle = fs.readFileSync(binaryPath, "latin1");
    expect(bundle.includes("Minified React error #")).toBe(true);
    expect(bundle.includes("https://react.dev/errors/")).toBe(true);
  }, 20000);

  test("outside a repo: prompts to init, y boots the app in the fresh repo", async () => {
    // Pre-renderer stdin territory (isTTY is what gates the prompt), so this
    // belongs to the PTY layer — the in-process harness never runs main.tsx.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stage-norepo-"));
    const session = await driver.launch({
      command: [binaryPath],
      cwd: dir,
      viewport: { cols: 120, rows: 34 },
      env: NO_HOST_ENV,
    });
    try {
      await session.screen.waitForText("create one here?", { timeoutMs: 15000 });
      await sendRaw(session, "y\n");
      await session.screen.waitForText("[2] Files", { timeoutMs: 15000 });
      expect(fs.existsSync(path.join(dir, ".git"))).toBe(true);
      expect((await session.status()).state).toBe("running");
    } finally {
      await session.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 45000);

  test("outside a repo: declining the init prompt exits nonzero, no .git", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stage-norepo-"));
    const session = await driver.launch({
      command: [binaryPath],
      cwd: dir,
      viewport: { cols: 120, rows: 34 },
      env: NO_HOST_ENV,
    });
    try {
      await session.screen.waitForText("create one here?", { timeoutMs: 15000 });
      await sendRaw(session, "n\n");
      const exit = await waitForProcessExit(session, 15000);
      expect(exit.code).not.toBe(0);
      expect(fs.existsSync(path.join(dir, ".git"))).toBe(false);
    } finally {
      await session.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 45000);

  test("an inherited GIT_DIR does not follow the binary into the cwd's repo", async () => {
    // The ONLY coverage of main.tsx's clearInheritedGitLocation() CALL SITE and
    // its position before the first detectRepo — the unit tests invoke the
    // helper themselves, and the in-process harness never runs main(). Drop or
    // hoist that line and stage (launched from a hook, where git exports
    // GIT_DIR + GIT_INDEX_FILE) shows the other repo's history here.
    const other = createFixtureRepo();
    seedCommit(other, "other.txt", "other\n", "other repo history");
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const session = await launchStage(repo, {
      env: {
        GIT_DIR: path.join(other.root, ".git"),
        GIT_INDEX_FILE: path.join(other.root, ".git/index"),
      },
    });
    try {
      await session.screen.waitForText("[2] Files", { timeoutMs: 15000 });
      const text = await session.screen.text();
      expect(text).toContain("initial commit");
      expect(text).not.toContain("other repo history");
    } finally {
      await session.stop();
      repo.dispose();
      other.dispose();
    }
  }, 45000);

  test("outside a repo with GIT_DIR set: exits, never offers to init", async () => {
    // The bare-dotfiles env workflow: cwd is the user's work tree, so an init
    // offer here would create a .git that shadows their real repo.
    const other = createFixtureRepo();
    seedBasicRepo(other);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stage-norepo-"));
    const session = await driver.launch({
      command: [binaryPath],
      cwd: dir,
      viewport: { cols: 120, rows: 34 },
      env: { ...NO_HOST_ENV, GIT_DIR: path.join(other.root, ".git"), GIT_WORK_TREE: other.root },
    });
    try {
      const exit = await waitForProcessExit(session, 15000);
      expect(exit.code).not.toBe(0);
      expect(await session.logs.text()).toContain("ignored inherited GIT_DIR, GIT_WORK_TREE");
      expect(fs.existsSync(path.join(dir, ".git"))).toBe(false);
    } finally {
      await session.stop();
      other.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 45000);

  test("the embedded grep worker answers in the shipped binary", async () => {
    // Guards the $bunfs worker-URL branch (grepWorkerClient.ts) and the build
    // entrypoint above: both break as a SILENT degrade — grep dead, every
    // other test green — so only a compiled-binary round-trip can catch them.
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const session = await launchStage(repo);
    try {
      await session.screen.waitForText("[2] Files", { timeoutMs: 15000 });
      await waitForInputReady(session); // keys before the stdin reader attaches are dropped
      await sendRaw(session, "\x07"); // ctrl+g — the search panel (live grep)
      await session.screen.waitForText("esc clear", { timeoutMs: 15000 });
      await sendRaw(session, "foxtrot"); // seeded in src/app.ts line 6
      await session.screen.waitForText("src/app.ts:6", { timeoutMs: 15000 });
    } finally {
      await session.stop();
    }
  }, 45000);

  test("boots, enters the alternate screen, and renders the panels", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const session = await launchStage(repo);
    try {
      await session.screen.waitForText("[2] Files", { timeoutMs: 15000 });
      const text = await session.screen.text();
      expect(text).toContain("[1] Status");
      expect(text).toContain("initial commit");
      expect((await session.status()).state).toBe("running");
    } finally {
      await session.stop();
      repo.dispose();
    }
  }, 30000);

  test("q exits cleanly and leaves the alternate screen", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const session = await launchStage(repo);
    try {
      await session.screen.waitForText("[2] Files", { timeoutMs: 15000 });
      await waitForInputReady(session);
      await sendRaw(session, "q");
      const exit = await waitForProcessExit(session, 10000);
      expect(exit.code).toBe(0);
      // Alternate screen must have been exited: the TUI frame is gone.
      const after = await session.screen.capture({ allowIncomplete: true });
      expect(after.text).not.toContain("[2] Files");
    } finally {
      await session.stop();
      repo.dispose();
    }
  }, 30000);

  test("ctrl+c tears down like q does", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    const session = await launchStage(repo);
    try {
      await session.screen.waitForText("[2] Files", { timeoutMs: 15000 });
      await waitForInputReady(session);
      await sendRaw(session, "\x03"); // ctrl+c
      const exit = await waitForProcessExit(session, 10000);
      expect(exit.code).toBe(0);
    } finally {
      await session.stop();
      repo.dispose();
    }
  }, 30000);

  test("a fatal error exits nonzero instead of wedging the terminal (zombie regression)", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    // The fault is injected by the launcher, not the app: schedule an uncaught
    // throw on the event loop, then run the real entrypoint unmodified. This is
    // the one test that must run from source — the injection works by importing
    // the entrypoint, which a compiled binary can't offer.
    const crashWrapper = `setTimeout(() => { throw new Error("injected test crash"); }, 1500); await import(${JSON.stringify(ENTRYPOINT)});`;
    const session = await launchStage(repo, { command: [BUN, "-e", crashWrapper] });
    try {
      await session.screen.waitForText("[2] Files", { timeoutMs: 15000 });
      // The injected crash fires; the process MUST exit (nonzero), not hang
      // holding the PTY in raw mode with dead keybindings.
      const exit = await waitForProcessExit(session, 10000);
      expect(exit.code).not.toBe(0);
      const logs = await session.logs.text();
      expect(logs).toContain("stage crashed");
    } finally {
      await session.stop();
      repo.dispose();
    }
  }, 30000);

  // The one handover case in-process tests cannot own: git honours GIT_EDITOR
  // over core.editor, and a spawned child gets a SNAPSHOT of the environment
  // (Bun.spawnSync does not see a later delete), so an in-process fixture
  // cannot make its editor win — while here the child's env is ours to set.
  // This is also the layer where "hand the real terminal to another program
  // and take it back" is the actual subject.
  test("C hands the terminal to $EDITOR and the commit lands", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("src/app.ts", "const alpha = 2;\n");
    repo.git("add -A");
    const editor = path.join(binaryDir, "pty-editor.sh");
    fs.writeFileSync(editor, `#!/bin/sh\nprintf '%s' 'from the editor' > "$1"\n`, { mode: 0o755 });
    const session = await launchStage(repo, { env: { GIT_EDITOR: editor } });
    try {
      // The STAGED file, not the panel chrome: the guard reads stagedCount,
      // and "[2] Files" paints before the first status load lands — a C sent
      // there is refused for having nothing staged.
      await session.screen.waitForText("1 staged", { timeoutMs: 15000 });
      await waitForInputReady(session);
      await sendRaw(session, "C");
      // The notice comes from HEAD moving, not from the child's exit code.
      await session.screen.waitForText("committed: from the editor", { timeoutMs: 15000 });
      expect(repo.git("log -1 --format=%s").trim()).toBe("from the editor");
      // …and the TUI has the terminal back: a key still reaches the app.
      // The handover is only complete if the app OWNS the terminal again:
      // resume() re-attaches raw mode, so settle before proving a key lands.
      await waitForInputReady(session);
      await sendRaw(session, "q");
      const exit = await waitForProcessExit(session, 10000);
      expect(exit.code).toBe(0);
    } finally {
      await session.stop();
      fs.rmSync(editor, { force: true });
      repo.dispose();
    }
  }, 45000);

  // The abort half of the same flow, here for the same reason: it spawns
  // `git commit`, and only this layer can pin the child's GIT_EDITOR. An
  // in-process copy would open the developer's real editor on the test
  // runner's stdin and block there.
  test("an editor that saves no message leaves HEAD alone and says so", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("src/app.ts", "const alpha = 2;\n");
    repo.git("add -A");
    const before = repo.git("rev-parse HEAD").trim();
    const editor = path.join(binaryDir, "pty-editor-empty.sh");
    fs.writeFileSync(editor, `#!/bin/sh\n: > "$1"\n`, { mode: 0o755 });
    const session = await launchStage(repo, { env: { GIT_EDITOR: editor } });
    try {
      await session.screen.waitForText("1 staged", { timeoutMs: 15000 });
      await waitForInputReady(session);
      await sendRaw(session, "C");
      await session.screen.waitForText("commit aborted", { timeoutMs: 15000 });
      expect(repo.git("rev-parse HEAD").trim()).toBe(before);
      // The staged work survives for another attempt.
      expect(repo.git("diff --cached --name-only").trim()).toBe("src/app.ts");
    } finally {
      await session.stop();
      fs.rmSync(editor, { force: true });
      repo.dispose();
    }
  }, 45000);

  // The reason the feature exists (spec §1): a prepare-commit-msg hook and
  // commit.template only ever reach a human on the editor path. This asserts
  // BOTH land in the buffer the editor is handed.
  test("the editor sees commit.template and the prepare-commit-msg hook's output", async () => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("src/app.ts", "const alpha = 2;\n");
    repo.git("add -A");
    repo.write(".gitmessage", "TEMPLATE LINE\n");
    repo.git("config commit.template .gitmessage");
    fs.writeFileSync(
      path.join(repo.root, ".git/hooks/prepare-commit-msg"),
      `#!/bin/sh\nprintf 'HOOK LINE\\n' >> "$1"\n`,
      { mode: 0o755 },
    );
    // Keep whatever git put in the buffer, so the commit records what the
    // editor was SHOWN — which is the thing under test.
    const editor = path.join(binaryDir, "pty-editor-keep.sh");
    fs.writeFileSync(editor, `#!/bin/sh\nexit 0\n`, { mode: 0o755 });
    const session = await launchStage(repo, { env: { GIT_EDITOR: editor } });
    try {
      await session.screen.waitForText("1 staged", { timeoutMs: 15000 });
      await waitForInputReady(session);
      await sendRaw(session, "C");
      await session.screen.waitForText("committed:", { timeoutMs: 15000 });
      const message = repo.git("log -1 --format=%B");
      expect(message).toContain("TEMPLATE LINE");
      expect(message).toContain("HOOK LINE");
    } finally {
      await session.stop();
      fs.rmSync(editor, { force: true });
      repo.dispose();
    }
  }, 45000);
});
