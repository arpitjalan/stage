// Chunk's chrome palettes use hunk's color math. Re-export the vendored
// module (the single source of truth) so the two trees can never drift.
export { blendHex, contrastRatio, relativeLuminance } from "../hunkdiff/ui/lib/color";
