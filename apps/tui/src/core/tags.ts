import { runGitText } from "./gitRunner";
import { parseDelimited } from "./parse";
import type { Tag } from "./types";

// Records NUL-separated, fields newline-separated, the free-form field LAST and
// rejoined. branches.ts gets away with the inverse (NUL fields / newline records)
// only because every field there is a ref name or a generated date; a tag's
// annotation subject is arbitrary text, so it must not sit upstream of a
// separator it could contain. Same reasoning as commits.ts — and %x1f-style
// separators are no safer: a message may legally contain those bytes.
const RECORD_SEP = "\0";
const FIELD_SEP = "\n";

// creatordate is git's alias resolving to the COMMITTER date on a commit-pointing
// (lightweight) ref and the TAGGER date on a tag object — the only date field
// populated for both kinds. %(committerdate) is empty/wrong on an annotated tag
// (a tag object carries a tagger header, no committer), and %(*committerdate) is
// empty for lightweight ones. Sorting by the field we display keeps the order
// explainable.
const FIELDS = [
  "%(refname:short)",
  "%(objecttype)",
  "%(*objecttype)",
  "%(objectname)",
  "%(objectname:short)",
  "%(*objectname)",
  "%(*objectname:short)",
  "%(creatordate:relative)",
  "%(contents:subject)",
];

/** Load tags, most recently created first. */
export async function loadTags(root: string): Promise<Tag[]> {
  const raw = await runGitText(
    ["for-each-ref", "refs/tags", "--sort=-creatordate", `--format=${FIELDS.join("%0a")}%00`],
    { cwd: root },
  );

  return parseDelimited(raw, RECORD_SEP, FIELD_SEP).flatMap(
    ([name, type, derefType, oid, shortOid, derefOid, derefShortOid, date, ...subject]) => {
      if (!name || !type) {
        return [];
      }
      const annotated = type === "tag";
      // An annotated tag's fields describe the tag OBJECT; the "*" fields are its
      // peeled target. A lightweight tag has no peel, so its own fields are it.
      const peeledType = derefType || type;
      const hash = derefOid || oid;
      const shortHash = derefShortOid || shortOid;
      return [
        {
          name,
          annotated,
          // `contents` on a LIGHTWEIGHT tag is the target COMMIT's message, so
          // its subject is that commit's — not a tag message. Only tag objects
          // have one of their own.
          message: annotated ? subject.join(FIELD_SEP) : "",
          date: date ?? "",
          commit: peeledType === "commit" && hash && shortHash ? { hash, shortHash } : undefined,
        },
      ];
    },
  );
}
