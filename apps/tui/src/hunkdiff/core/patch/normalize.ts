// Adapted from hunk (https://github.com/modem-dev/hunk, MIT) v0.25.0 (03f7ea4).
import { sanitizeGitPatch } from "./gitFormat";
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
  return (
    text
      // Keep each line of the hunk intact, even if a control string is unterminated.
      .replace(/\x1bP[^\n]*?\x1b\\/g, "")
      .replace(/\x1b\][^\n]*?(?:\x07|\x1b\\)/g, "")
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
      .replace(/\x1b[@-_]/g, "")
  );
}
/* oxlint-enable no-control-regex */

/** Clean patch text and retain exact decoded paths beside parser-safe headers. */
export function sanitizePatch(patchText: string) {
  return sanitizeGitPatch(
    stripGitLogMetadata(stripTerminalControl(patchText.replaceAll("\r\n", "\n"))),
  );
}
