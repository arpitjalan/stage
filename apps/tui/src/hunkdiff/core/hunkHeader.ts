// Vendored from hunk (https://github.com/modem-dev/hunk, MIT) at 059dd13; local changes marked STAGE:.
// The synthesized line counts follow hunk v0.25.0.
import type { Hunk } from "@pierre/diffs";

/** Format a unified-diff hunk header exactly as Hunk should display it. */
export function formatHunkHeader(hunk: Hunk) {
  const specs =
    hunk.hunkSpecs?.trimEnd() ??
    `@@ -${hunk.deletionStart},${hunk.deletionCount} +${hunk.additionStart},${hunk.additionCount} @@`;
  // STAGE: @pierre/diffs' hunkSpecs already ends with the function context;
  // unconditionally appending hunkContext rendered it twice ("… @@ const x;
  // const x;"). If the specs line carries ANY tail after its closing "@@",
  // trust it — substring comparison would break on whitespace normalization
  // differences between the raw tail and the parsed hunkContext.
  const closer = specs.indexOf("@@", 2);
  const specsCarryContext = closer >= 0 && specs.slice(closer + 2).trim() !== "";
  if (hunk.hunkContext && !specsCarryContext) {
    return `${specs} ${hunk.hunkContext}`;
  }
  return specs;
}
