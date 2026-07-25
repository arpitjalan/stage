/**
 * Thin wrapper over the `termctrl` binary that ships inside apps/tui's
 * node_modules (terminal-control). No new dependency: the capture is a dev
 * task that already requires `bun install --cwd apps/tui`.
 */

import { existsSync } from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "../../../..");
const BUNDLED = path.join(REPO_ROOT, "apps/tui/node_modules/.bin/termctrl");

/** Sockets live under a short path — the default runtime dir overflows the
 *  unix socket length limit inside deep scratch directories. */
const RUNTIME_DIR = "/tmp/stage-mockups";

function termctrlPath() {
  if (existsSync(BUNDLED)) {
    return BUNDLED;
  }
  return "termctrl";
}

export type Screen = {
  version: number;
  cols: number;
  rows: number;
  foreground: Rgb;
  background: Rgb;
  cells: Cell[];
};

export type Rgb = { r: number; g: number; b: number };

export type Cell = {
  x: number;
  y: number;
  text: string;
  width: number;
  foreground: Rgb | null;
  background: Rgb | null;
  attributes: {
    bold: boolean;
    italic: boolean;
    faint: boolean;
    invisible: boolean;
    strikethrough: boolean;
    overline: boolean;
    underline: string | null;
  };
};

async function run(args: string[]) {
  const proc = Bun.spawn([termctrlPath(), ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, TERMCTRL_RUNTIME_DIR: RUNTIME_DIR },
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (code !== 0) {
    throw new Error(`termctrl ${args.join(" ")} failed:\n${stderr || stdout}`);
  }
  return stdout;
}

export class Session {
  constructor(private readonly name: string) {}

  static async start(
    name: string,
    options: { cols: number; rows: number; cwd: string; command: string[]; env: Record<string, string> },
  ) {
    const session = new Session(name);
    await session.stop().catch(() => {});
    const inlineEnv = Object.entries(options.env)
      .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
      .join(" ");
    await run([
      "start",
      name,
      // The OpenTUI host handshake: without it the app never learns the size.
      "--host",
      "opentui",
      "--cols",
      String(options.cols),
      "--rows",
      String(options.rows),
      "--",
      "bash",
      "-lc",
      `cd ${JSON.stringify(options.cwd)} && exec env ${inlineEnv} ${options.command.map((part) => JSON.stringify(part)).join(" ")}`,
    ]);
    return session;
  }

  wait(text: string, timeoutMs = 30_000) {
    return run(["wait", this.name, text, "--timeout", String(timeoutMs)]);
  }

  send(keys: string[]) {
    return keys.length === 0 ? Promise.resolve("") : run(["send", this.name, ...keys]);
  }

  async screen(): Promise<Screen> {
    return JSON.parse(await run(["show", this.name, "--format", "json"])) as Screen;
  }

  text() {
    return run(["show", this.name]);
  }

  stop() {
    return run(["stop", this.name]);
  }

  /**
   * Stop every session this tool owns.
   *
   * A graph capture reboots dozens of times, and a `stop` racing the app's own
   * render occasionally leaves the session (and its `bun main.tsx` child) alive —
   * measured at 2 strays out of 85 reboots. Harmless once, but a long run would
   * accumulate them, so sweep at the end.
   */
  static async stopAll(prefix = "mockup-") {
    const listed = await run(["list"]).catch(() => "");
    const names = listed
      .split("\n")
      .map((line) => line.trim().split(/\s+/)[0] ?? "")
      .filter((name) => name.startsWith(prefix));
    for (const name of names) {
      await run(["stop", name]).catch(() => {});
    }
    return names.length;
  }
}
