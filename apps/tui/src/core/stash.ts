import { runGitText } from "./gitRunner";
import { parseDelimited } from "./parse";
import type { StashEntry } from "./types";

const FIELD_SEP = "\0";

/** Load the stash list for the stash panel. */
export async function loadStashes(root: string): Promise<StashEntry[]> {
  const raw = await runGitText(["stash", "list", `--format=%gd%x00%gs`], { cwd: root });

  return parseDelimited(raw, "\n", FIELD_SEP).flatMap(([ref, summary]) => {
    if (!ref) {
      return [];
    }
    return [{ ref, summary: summary ?? "" }];
  });
}
