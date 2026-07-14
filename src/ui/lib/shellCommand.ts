/**
 * Run a resolved custom command attached to the REAL terminal (interactive
 * output mode) — for `gh`, an editor, a pager, anything that needs a tty. Like
 * the config-editor session, the CALLER suspends/resumes the renderer around
 * this; spawnSync blocks the event loop deliberately so the render loop can't
 * paint over the command. The command is already interpolated + auto-quoted.
 */
export function runShellCommandInTerminal(
  root: string,
  command: string,
): { ok: true; exitCode: number | null } | { ok: false; error: string } {
  try {
    const result = Bun.spawnSync(["/bin/sh", "-c", command], {
      cwd: root,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    // exitCode is null when a signal killed it (the user Ctrl-C'ing an
    // interactive command) — the caller distinguishes that from a real code.
    return { ok: true, exitCode: result.exitCode };
  } catch (error) {
    // spawn itself failing (no /bin/sh, fd exhaustion) must stay in-contract —
    // a throw would crash the TUI via the unhandledRejection handler.
    return { ok: false, error: (error as Error).message };
  }
}
