import { runGitText } from "./gitRunner";
import { parseDelimited } from "./parse";
import type { StashEntry } from "./types";

const FIELD_SEP = "\0";

/** Load the stash list for the stash panel. */
export async function loadStashes(root: string): Promise<StashEntry[]> {
  // %gs stays LAST: it is free-form (a stash of a commit carries its subject),
  // so anything after it could not be split off reliably.
  const raw = await runGitText(["stash", "list", `--format=%gd%x00%H%x00%gs`], { cwd: root });

  return parseDelimited(raw, "\n", FIELD_SEP).flatMap(([ref, hash, summary]) => {
    if (!ref) {
      return [];
    }
    return [{ ref, hash: hash ?? "", summary: summary ?? "" }];
  });
}
