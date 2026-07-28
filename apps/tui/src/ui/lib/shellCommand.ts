/**
 * The device path of the terminal stage is attached to ("/dev/ttys004"), or
 * null when there is none (a piped run, the test renderer). `tty` reads the
 * name of ITS OWN stdin, which is ours by inheritance — the shell idiom
 * `GPG_TTY=$(tty)` verbatim, and the only portable answer: node exposes
 * isatty(), never ttyname(), and /proc/self/fd is Linux-only.
 */
export function currentTtyPath(): string | null {
  if (process.stdin.isTTY) {
    try {
      const result = Bun.spawnSync(["tty"], { stdin: "inherit", stdout: "pipe", stderr: "ignore" });
      const name = result.stdout.toString().trim();
      if (result.exitCode === 0 && name.startsWith("/dev/")) {
        return name;
      }
    } catch {
      // No `tty` binary: fall through to whatever the environment claims.
    }
  }
  // Our stdin is a pipe, so we cannot name the terminal — but a shell that
  // exports GPG_TTY (gpg's own documented setup) already named one, and
  // pinentry opens that device directly rather than through our fds, so it is
  // still an answer. Preferred SECOND because an inherited value can be stale.
  const inherited = process.env["GPG_TTY"];
  return inherited !== undefined && inherited.startsWith("/dev/") ? inherited : null;
}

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
