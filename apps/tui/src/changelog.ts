/**
 * Release notes for the versions a user skipped past.
 *
 * The notes come from releases.json, which release.yml publishes out of
 * CHANGELOG.md — the same words as the GitHub release body, because there is
 * one place they are written. Fetched rather than bundled: this also answers
 * "what is in the release I do not have yet", which a file compiled into the
 * running binary can never know.
 */
import { compareVersions } from "./updateCheck";

const DEFAULT_NOTES_URL = "https://stagetui.com/releases.json";

/** Every release's notes, for a project with a few years of them. A body past
 *  this is not that document, and is not something to hand to JSON.parse. */
const NOTES_MAX_BYTES = 512 * 1024;

export interface ReleaseNote {
  /** As the tag is spelled: v-prefixed. */
  tag: string;
  /** Without the v, for comparing against VERSION. */
  version: string;
  /** The markdown under that version's heading. */
  notes: string;
}

function isReleaseNote(value: unknown): value is ReleaseNote {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record["tag"] === "string" &&
    typeof record["version"] === "string" &&
    typeof record["notes"] === "string" &&
    // Shape-checked before either string reaches a comparison or the screen:
    // this is remote input from a host that can be wrong or hostile.
    /^v[0-9]/.test(record["tag"]) &&
    /^[0-9]/.test(record["version"])
  );
}

/**
 * Every published release's notes, or null.
 *
 * Null for every uninteresting case — offline, a 404 before the first release
 * publishes one, a body that is not the document, an entry with the wrong
 * shape. The caller shows nothing, exactly as the update check reports nothing.
 */
export async function fetchReleaseNotes(): Promise<ReleaseNote[] | null> {
  const url = process.env["STAGE_NOTES_URL"] || DEFAULT_NOTES_URL;
  try {
    const response = await fetch(url);
    if (!response.ok) {
      return null;
    }
    const body = await response.text();
    if (body.length > NOTES_MAX_BYTES) {
      return null;
    }
    const parsed: unknown = JSON.parse(body);
    if (!Array.isArray(parsed)) {
      return null;
    }
    // One bad entry drops that entry, not the whole document: a release with a
    // malformed section must not hide every other release's notes.
    const notes = parsed.filter(isReleaseNote);
    return notes.length > 0 ? notes : null;
  } catch {
    return null;
  }
}

/**
 * The releases in `(after, upTo]`, newest first.
 *
 * A half-open range on purpose: `after` is the version the user was last told
 * about, so its own notes were already shown. `upTo` is the version they are
 * running now, and a release NEWER than that has not been installed — its
 * notes belong to the update prompt, not to this.
 */
export function notesBetween(
  all: readonly ReleaseNote[],
  after: string,
  upTo: string,
): ReleaseNote[] {
  return all
    .filter(
      (note) =>
        compareVersions(note.version, after) > 0 && compareVersions(note.version, upTo) <= 0,
    )
    .sort((left, right) => compareVersions(right.version, left.version));
}
