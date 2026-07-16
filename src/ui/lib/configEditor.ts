import fs from "node:fs";
import path from "node:path";
import { configPath } from "../../core/config";
import { editFileAndWaitCommand, guessEditorCommand } from "../../core/editor";

/**
 * The blocking editor session for config.json: the shared editor resolution
 * (core/editor — core.editor → GIT_EDITOR → VISUAL → EDITOR, preset
 * templates), through each preset's edit-and-WAIT shape: the reload on return
 * only makes sense when the editor blocked until the edit was done, which is
 * what the GUI presets' --wait flags buy (a bare `code` returns immediately
 * and the reload would fire before the user typed anything). The CALLER owns
 * suspending/resuming the renderer around this — spawnSync blocks the event
 * loop deliberately so the render loop cannot paint over the editor.
 *
 * A non-zero exit is reported, not treated as success: `:cq` is the editor
 * idiom for "abort, change nothing", so the caller must skip the reload.
 */
export async function openConfigInEditor(
  root: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const file = configPath();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, "{}\n");
    }
  } catch (error) {
    return { ok: false, error: `cannot create ${file}: ${(error as Error).message}` };
  }
  const editor = await guessEditorCommand(root);
  const command = editFileAndWaitCommand(editor, file);
  let result: ReturnType<typeof Bun.spawnSync>;
  try {
    result = Bun.spawnSync(["/bin/sh", "-c", command], {
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
  } catch (error) {
    // spawn itself failing (no /bin/sh, fd exhaustion) must keep the
    // {ok:false} contract — a throw here would crash the whole TUI via the
    // unhandledRejection handler.
    return { ok: false, error: `cannot run editor: ${(error as Error).message}` };
  }
  if (result.exitCode !== 0) {
    // exitCode is null when a signal killed the editor; 127 is the shell's
    // "command not found". Same verdict either way: abort, change nothing.
    const reason =
      result.exitCode === null
        ? "editor killed by a signal"
        : result.exitCode === 127
          ? `editor not found (${editor})`
          : `editor exited with ${result.exitCode}`;
    return { ok: false, error: reason };
  }
  return { ok: true };
}

/**
 * Post-edit sanity gate: loadConfig() deliberately swallows a broken file
 * (startup must never crash on one), but right after an edit that silence
 * would read as "reset everything to defaults" — a typo'd comma nuking the
 * user's theme. A missing file is FINE (deleting config.json is the reset
 * gesture); existing-but-unparseable is the case to refuse.
 */
export async function configFileIsParseable(): Promise<boolean> {
  const file = Bun.file(configPath());
  try {
    if (!(await file.exists())) {
      return true;
    }
    await file.json();
    return true;
  } catch {
    return false;
  }
}
