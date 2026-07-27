import type { SignatureStatus } from "../../core/types";
import type { StageTheme } from "../theme";

/** One rendered commit-header row: the text and its color. */
export interface CommitSignatureLine {
  text: string;
  fg: string;
}

/**
 * The commit meta box devotes this many rows to labelled headers
 * (commit/Author/Date, plus the signature row when one renders). MainPane
 * paints them and sectionPlacements skips them, so both read it from here.
 */
export function commitHeaderRowCount(status: SignatureStatus | undefined): number {
  return status !== undefined && rendersSignatureLine(status) ? 4 : 3;
}

/**
 * The `Signed: …` header row for a commit's %G?/%GS pair, or null when nothing
 * should render. "Signed: " is exactly 8 columns, matching "Author: "/"Date:   ".
 *
 * %GS is EMPTY for several statuses git still calls signed (probed: U and B),
 * so the name is appended only when git supplied one.
 */
export function commitSignatureLine(
  status: SignatureStatus,
  signer: string,
  theme: StageTheme,
): CommitSignatureLine | null {
  if (!rendersSignatureLine(status)) {
    return null;
  }
  const name = signer.trim();
  switch (status) {
    case "G":
      return { text: name ? `Signed: good — ${name}` : "Signed: good", fg: theme.added };
    case "B":
      return { text: "Signed: BAD signature", fg: theme.removed };
    case "U":
      return { text: "Signed: good, untrusted key", fg: theme.modified };
    case "X":
      return { text: "Signed: good, signature expired", fg: theme.modified };
    case "Y":
      return { text: "Signed: good, key expired", fg: theme.modified };
    case "R":
      return { text: "Signed: good, key revoked", fg: theme.modified };
    default:
      return { text: "Signed: cannot verify", fg: theme.modified };
  }
}

/** "N" renders NOTHING: `git log --show-signature` says nothing about an
 *  unsigned commit, and a "Signed: none" row would land on every ordinary
 *  commit in every repo. */
function rendersSignatureLine(status: SignatureStatus): boolean {
  return status !== "N";
}
