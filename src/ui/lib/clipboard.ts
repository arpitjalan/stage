/**
 * System clipboard via the OSC 52 escape sequence: the TERMINAL performs the
 * copy, so it works over ssh and needs no pbcopy/xclip. OSC sequences don't
 * touch the cell grid, so writing straight to stdout is safe under opentui.
 * The escape bytes are spelled as \u escapes deliberately — raw control
 * characters in source are invisible and have already misled one review.
 */

// Terminals cap OSC 52 payloads (xterm defaults near 8KB; most modern ones
// allow far more). Past the cap they silently drop or truncate — reporting
// "copied" for a silently-dropped payload would lie, so callers must surface
// the false return instead.
const MAX_TEXT_BYTES = 72_000; // ≈ 96KB base64, within common caps

/**
 * Copy text to the clipboard. Returns false when the text exceeds the OSC 52
 * size budget (nothing written — the caller should say so). Without a TTY
 * (tests, pipes) there is no terminal to interpret the escape: skip the write
 * but return true so notice flows behave as in a real terminal.
 */
export function copyToClipboard(text: string): boolean {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.byteLength > MAX_TEXT_BYTES) {
    return false;
  }
  if (process.stdout.isTTY) {
    process.stdout.write(`\u001b]52;c;${bytes.toString("base64")}\u0007`);
  }
  return true;
}
