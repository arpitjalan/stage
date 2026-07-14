/**
 * POSIX-shell single-quote a value so it survives spaces, quotes, `$`,
 * backticks, and every metacharacter when interpolated into a `sh -c` command
 * line. Single quotes disable ALL shell interpretation; an embedded quote is
 * closed, escaped, and reopened (`'\''`) — the standard, injection-safe idiom.
 * This is the auto-quote primitive for custom-command templates and the
 * editor-path building in rebase.ts.
 */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
