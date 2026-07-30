/**
 * POSIX-shell single-quote a value so it survives spaces, quotes, `$`,
 * backticks, and every metacharacter when interpolated into a `sh -c` command
 * line. Single quotes disable ALL shell interpretation; an embedded quote is
 * closed, escaped, and reopened (`'\''`) — the standard, injection-safe idiom.
 * This backs a custom-command template's `| quote` and the
 * editor-path building in rebase.ts.
 */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
