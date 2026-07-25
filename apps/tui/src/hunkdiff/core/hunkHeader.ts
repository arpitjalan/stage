// Vendored from hunk (https://github.com/modem-dev/hunk, MIT) at 059dd13; local changes marked STAGE:.
import type { Hunk } from "@pierre/diffs";

/** Format a unified-diff hunk header exactly as Hunk should display it. */
export function formatHunkHeader(hunk: Hunk) {
  const specs =
    hunk.hunkSpecs ??
    `@@ -${hunk.deletionStart},${hunk.deletionLines} +${hunk.additionStart},${hunk.additionLines} @@`;
  // STAGE: @pierre/diffs' hunkSpecs already ends with the function context;
  // unconditionally appending hunkContext rendered it twice ("… @@ const x;
  // const x;"). If the specs line carries ANY tail after its closing "@@",
  // trust it — substring comparison would break on whitespace normalization
  // differences between the raw tail and the parsed hunkContext.
  const closer = specs.lastIndexOf("@@");
  const specsCarryContext = closer >= 0 && specs.slice(closer + 2).trim() !== "";
  if (hunk.hunkContext && !specsCarryContext) {
    return `${specs} ${hunk.hunkContext}`;
  }
  return specs;
}
