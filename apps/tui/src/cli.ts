import { parseArgs } from "node:util";
import { availableThemeIds } from "./ui/theme";

export const CLI_OPTIONS = {
  theme: { type: "string", short: "t" },
  version: { type: "boolean", short: "v" },
  help: { type: "boolean", short: "h" },
  import: { type: "boolean" },
  licenses: { type: "boolean" },
} as const;

export const CLI_COMMANDS = ["update"] as const;

export const HELP_TEXT = `stage — a lazygit-style git TUI with hunk's diff rendering

Usage:
  stage [--theme <id>]
  stage update

Commands:
  update               Install the newest release over this binary

Options:
  --theme,   -t <id>   Any hunkdiff theme id, or "auto" to follow the terminal's
                       light/dark background (default: github-dark-default)
  --version, -v        Print the version and exit
  --help,    -h        Show this help
  --licenses           Print the licences of everything this binary embeds

  --import [path]      Translate lazygit's config.yml into stage's
                       config (keybindings and the settings that match), then
                       report what it left alone

Themes include: ${availableThemeIds().slice(0, 6).join(", ")}, …
`;

export interface CliArgs {
  theme: string | undefined;
  help: boolean;
  version: boolean;
  update: boolean;
  import: boolean;
  importFrom: string | undefined;
  licenses: boolean;
}

/** A usage error, already phrased for the user. Anything else is a bug. */
export class CliError extends Error {}

/** parseArgs explains how to pass a leading-dash positional after naming the
 *  bad flag; only the first sentence is the answer to "what did I type wrong". */
function terse(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const first = message.split(". ")[0] ?? message;
  return first.charAt(0).toLowerCase() + first.slice(1);
}

export function readArgs(argv: string[]): CliArgs {
  let values: Record<string, string | boolean | undefined>;
  let positionals: string[];
  try {
    // Bun's guide passes Bun.argv, which would make the executable and script
    // path the first two positionals — the slot a subcommand needs.
    ({ values, positionals } = parseArgs({
      args: argv,
      options: CLI_OPTIONS,
      allowPositionals: true,
      strict: true,
    }));
  } catch (error) {
    throw new CliError(`${terse(error)} (try --help)`);
  }

  // --import's optional path and a subcommand share the positional slot.
  const isImport = values["import"] === true;
  const command = isImport ? undefined : positionals[0];
  if (command !== undefined && !(CLI_COMMANDS as readonly string[]).includes(command)) {
    throw new CliError(`unknown command '${command}' (try --help)`);
  }
  if (!isImport && positionals.length > 1) {
    throw new CliError(`unexpected argument '${positionals[1]}' (try --help)`);
  }

  const theme = values["theme"];
  return {
    theme: typeof theme === "string" ? theme : undefined,
    help: values["help"] === true,
    version: values["version"] === true,
    update: command === "update",
    import: isImport,
    importFrom: isImport ? positionals[0] : undefined,
    licenses: values["licenses"] === true,
  };
}
