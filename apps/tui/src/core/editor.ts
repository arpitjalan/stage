import path from "node:path";
import { runGit } from "./gitRunner";
import { shellQuote } from "./shell";

/**
 * Editor resolution + command templates, ported from lazygit's editor presets
 * (pkg/config/editor_presets.go @080da5c). Three shapes per editor: plain
 * edit, edit at a line, and edit-and-WAIT (the config.json flow — the caller
 * must block until the edit is done to reload safely; GUI editors need their
 * --wait flags for that). `suspend` says whether the TUI must hand over the
 * terminal (terminal editors) or keep running (GUI editors open elsewhere).
 */

export interface EditorCommand {
  command: string;
  /** True = suspend the TUI and block; false = fire in the background. */
  suspend: boolean;
}

interface EditorPreset {
  edit: (file: string) => string;
  editAtLine: (file: string, line: number) => string;
  /** Always blocks until the edit session ends, whatever `suspend` says. */
  editAtLineAndWait: (file: string, line: number) => string;
  suspend: boolean;
}

/** lazygit's standard terminal-editor shape: `editor +<line> -- <file>`. */
function terminalPreset(editor: string): EditorPreset {
  return {
    edit: (file) => `${editor} -- ${shellQuote(file)}`,
    editAtLine: (file, line) => `${editor} +${line} -- ${shellQuote(file)}`,
    editAtLineAndWait: (file, line) => `${editor} +${line} -- ${shellQuote(file)}`,
    suspend: true,
  };
}

/** `editor -- <file>:<line>` (helix, zed, sublime's argument shape). */
function colonLinePreset(editor: string, waitFlag: string, suspend: boolean): EditorPreset {
  const waiting = waitFlag ? `${editor} ${waitFlag}` : editor;
  return {
    edit: (file) => `${editor} -- ${shellQuote(file)}`,
    editAtLine: (file, line) => `${editor} -- ${shellQuote(`${file}:${line}`)}`,
    editAtLineAndWait: (file, line) => `${waiting} -- ${shellQuote(`${file}:${line}`)}`,
    suspend,
  };
}

// lazygit's preset table, minus nvim-remote/acme (both opt-in via its
// os.editPreset config, which stage doesn't have). Keyed by the guessed
// editor's basename.
const PRESETS: Record<string, EditorPreset> = {
  vi: terminalPreset("vi"),
  vim: terminalPreset("vim"),
  nvim: terminalPreset("nvim"),
  lvim: terminalPreset("lvim"),
  emacs: terminalPreset("emacs"),
  nano: terminalPreset("nano"),
  kak: terminalPreset("kak"),
  micro: {
    edit: (file) => `micro ${shellQuote(file)}`,
    editAtLine: (file, line) => `micro +${line} ${shellQuote(file)}`,
    editAtLineAndWait: (file, line) => `micro +${line} ${shellQuote(file)}`,
    suspend: true,
  },
  helix: colonLinePreset("helix", "", true),
  hx: colonLinePreset("hx", "", true),
  code: {
    edit: (file) => `code --reuse-window -- ${shellQuote(file)}`,
    editAtLine: (file, line) => `code --reuse-window --goto -- ${shellQuote(`${file}:${line}`)}`,
    editAtLineAndWait: (file, line) =>
      `code --reuse-window --goto --wait -- ${shellQuote(`${file}:${line}`)}`,
    suspend: false,
  },
  subl: colonLinePreset("subl", "--wait", false),
  zed: colonLinePreset("zed", "--wait", false),
  bbedit: {
    edit: (file) => `bbedit -- ${shellQuote(file)}`,
    editAtLine: (file, line) => `bbedit +${line} -- ${shellQuote(file)}`,
    editAtLineAndWait: (file, line) => `bbedit +${line} --wait -- ${shellQuote(file)}`,
    suspend: false,
  },
  xed: {
    edit: (file) => `xed -- ${shellQuote(file)}`,
    editAtLine: (file, line) => `xed --line ${line} -- ${shellQuote(file)}`,
    editAtLineAndWait: (file, line) => `xed --line ${line} --wait -- ${shellQuote(file)}`,
    suspend: false,
  },
};

/**
 * The user's editor COMMAND LINE, lazygit's guess order: git core.editor →
 * GIT_EDITOR → VISUAL → EDITOR → "vi" (git's own last resort; lazygit falls
 * back to vim templates even for unknown editors — running an editor the user
 * never named — which we deliberately do not copy). "Trusted" here includes
 * the repo-LOCAL .git/config: a core.editor there runs through the shell,
 * exactly as git itself and lazygit treat it (clone never transfers it).
 */
export async function guessEditorCommand(root: string): Promise<string> {
  const result = await runGit(["config", "--get", "core.editor"], {
    cwd: root,
    acceptExitCodes: [0, 1], // 1 = unset
  });
  const fromGit = result.exitCode === 0 ? result.stdout.trim() : "";
  return (
    fromGit ||
    (process.env.GIT_EDITOR ?? "").trim() ||
    (process.env.VISUAL ?? "").trim() ||
    (process.env.EDITOR ?? "").trim() ||
    "vi"
  );
}

/**
 * The preset for an editor command line. A single-word command with a known
 * basename gets lazygit's exact templates; anything else — an unknown editor
 * OR a command carrying its own flags — gets the standard terminal shape
 * built from the user's FULL string. lazygit instead drops the flags of a
 * known editor and silently substitutes vim for an unknown one; keeping the
 * user's command intact is the deliberate divergence.
 */
function presetFor(editorCommand: string): EditorPreset {
  const words = editorCommand.split(" ");
  if (words.length === 1) {
    const preset = PRESETS[path.basename(words[0] ?? "")];
    if (preset) {
      return preset;
    }
  }
  return terminalPreset(editorCommand);
}

export function editFileCommand(editorCommand: string, file: string): EditorCommand {
  const preset = presetFor(editorCommand);
  return { command: preset.edit(file), suspend: preset.suspend };
}

export function editFileAtLineCommand(
  editorCommand: string,
  file: string,
  line: number,
): EditorCommand {
  const preset = presetFor(editorCommand);
  return { command: preset.editAtLine(file, line), suspend: preset.suspend };
}

/** The blocking shape (config.json edits): returns when the edit is DONE. */
export function editFileAndWaitCommand(editorCommand: string, file: string): string {
  return presetFor(editorCommand).editAtLineAndWait(file, 1);
}

/**
 * The OS opener for `o` — lazygit's os.open default per platform. Fire and
 * forget: the handler never suspends and reports only spawn failure.
 */
export function openFileCommand(file: string): string {
  return process.platform === "darwin"
    ? `open -- ${shellQuote(file)}`
    : `xdg-open ${shellQuote(file)} > /dev/null 2>&1`;
}

/**
 * The OS opener for a web URL (the forge browser verbs). Returns null unless
 * the URL is http(s): our own hostingService always builds https URLs, but a
 * scheme allowlist means a malformed remote can never make us hand the shell
 * an arbitrary scheme (file://, custom handlers). The URL is single-quoted, so
 * even inside the accepted schemes nothing in it reaches the shell unquoted.
 */
export function openUrlCommand(url: string): string | null {
  if (!/^https?:\/\//i.test(url)) {
    return null;
  }
  return process.platform === "darwin"
    ? `open -- ${shellQuote(url)}`
    : `xdg-open ${shellQuote(url)} > /dev/null 2>&1`;
}
