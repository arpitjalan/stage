// STAGE: stage-authored — the single-sided highlighting decision, pure and
// testable. Skip the old side exactly when no old-side row can render:
// hints DROPS deletion rows (the gutter carries the signal; intra-line
// word-diff emphasis is deliberately lost with them — VS Code's dirty
// buffer doesn't word-diff either); a clean file has no deletion rows to
// show in any mode. Modified inplace/diff keeps both sides — deleted lines
// deserve their colors, and grammar state is line-stateful (correct
// deletion tokens need the old document walked anyway).
import type { HighlightSides } from "../ui/diff/useHighlightedDiff";
import type { FileViewStyle } from "../ui/diff/pierre";

export function resolveHighlightSides(
  fileViewStyle: FileViewStyle | undefined,
  deletions: number | undefined,
): HighlightSides {
  if (fileViewStyle === "hints") {
    return "new";
  }
  if (fileViewStyle !== undefined && (deletions ?? 0) === 0) {
    return "new";
  }
  return "both";
}
