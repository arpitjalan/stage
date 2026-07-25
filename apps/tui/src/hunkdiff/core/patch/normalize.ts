// Vendored from hunk (https://github.com/modem-dev/hunk, MIT) at 059dd13; local changes marked STAGE:.
import { normalizeGitPatchPrefixes } from "./gitFormat";
import { stripGitLogMetadata } from "./gitLog";

/** Escape only path characters that break unified-diff header parsing. */
export function escapeUntrackedPatchPath(path: string) {
  return path
    .replaceAll("\\", "\\\\")
    .replaceAll("\t", "\\t")
    .replaceAll("\n", "\\n")
    .replaceAll("\r", "\\r");
}

/** Remove terminal escape sequences so Git-colored pager input still parses as plain patch text. */
// STAGE: stage lint runs no-control-regex; stripping terminal escapes is the point here
/* oxlint-disable no-control-regex */
export function stripTerminalControl(text: string) {
  return text
    .replace(/\x1bP[\s\S]*?\x1b\\/g, "")
    .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-_]/g, "");
}
/* oxlint-enable no-control-regex */

/** Normalize patch text into the parser-friendly form used throughout Hunk. */
export function normalizePatchText(patchText: string) {
  return normalizeGitPatchPrefixes(
    stripGitLogMetadata(stripTerminalControl(patchText.replaceAll("\r\n", "\n"))),
  );
}
