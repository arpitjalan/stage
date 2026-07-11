import { runGitText } from "./gitRunner";
import type { Branch } from "./types";

// NUL fields / newline records: ref names and generated dates cannot contain
// either byte, unlike %x1f which may appear in commit subjects.
const FIELD_SEP = "\0";

/** Load local branches, most recently committed first (like lazygit). */
export async function loadBranches(root: string): Promise<Branch[]> {
  const format = [
    "%(HEAD)",
    "%(refname:short)",
    "%(upstream:short)",
    "%(upstream:track)",
    "%(committerdate:relative)",
  ].join("%00");

  const raw = await runGitText(
    ["for-each-ref", "refs/heads", "--sort=-committerdate", `--format=${format}`],
    { cwd: root },
  );

  return raw
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      const [head, name, upstream, track, date] = line.split(FIELD_SEP);
      if (!name || date === undefined) {
        return [];
      }
      return [
        {
          name,
          isHead: head === "*",
          upstream: upstream || undefined,
          track: parseTrack(track),
          date,
        },
      ];
    });
}

/** Parse `%(upstream:track)` text like "[ahead 1, behind 2]" or "[gone]". */
function parseTrack(raw: string | undefined): Branch["track"] {
  if (!raw) {
    return undefined;
  }
  if (raw.includes("gone")) {
    return { ahead: 0, behind: 0, gone: true };
  }
  const ahead = Number(/ahead (\d+)/.exec(raw)?.[1] ?? 0);
  const behind = Number(/behind (\d+)/.exec(raw)?.[1] ?? 0);
  if (ahead === 0 && behind === 0) {
    return undefined;
  }
  return { ahead, behind, gone: false };
}
