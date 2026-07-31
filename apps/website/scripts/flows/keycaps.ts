/**
 * Keycaps for the video overlay, DERIVED from the keys actually sent.
 *
 * The captions used to spell their own key ("space — stage the selection"),
 * which is a second copy of the keystroke and free to drift from it. Here the
 * caps come from the termctrl atom itself, so the overlay cannot show `v` while
 * the recording pressed `j`.
 */

/** Named atoms termctrl accepts, mapped to what a keyboard calls them. */
const SPECIAL: Record<string, string[]> = {
  enter: ["enter"],
  escape: ["esc"],
  tab: ["tab"],
  "shift-tab": ["shift", "tab"],
  backspace: ["bksp"],
  delete: ["del"],
  up: ["↑"],
  down: ["↓"],
  left: ["←"],
  right: ["→"],
  "page-up": ["pgup"],
  "page-down": ["pgdn"],
  home: ["home"],
  end: ["end"],
};

/**
 * One key atom → the caps to draw.
 *
 * An uppercase letter is a SHIFTED key, and the app's own footer spells it that
 * way ("shift+tab", "J/K"), so the overlay does too rather than showing a bare
 * capital that reads as a different key.
 */
export function capsFor(atom: string): string[] {
  const ctrl = /^ctrl-([a-z])$/.exec(atom);
  if (ctrl) {
    return ["ctrl", ctrl[1]!];
  }
  if (atom in SPECIAL) {
    return SPECIAL[atom]!;
  }
  if (atom.startsWith("text:")) {
    const text = atom.slice("text:".length);
    if (text === " ") {
      return ["space"];
    }
    if (/^[A-Z]$/.test(text)) {
      return ["shift", text.toLowerCase()];
    }
    return [text];
  }
  throw new Error(`no keycap mapping for atom "${atom}" — add one to keycaps.ts`);
}

/** Every cap for a beat, with `+` separators handled by the renderer. */
export function capsForBeat(keys: string[]): string[] {
  return keys.flatMap(capsFor);
}
