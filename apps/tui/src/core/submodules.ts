import fs from "node:fs";
import path from "node:path";
import { runGitText } from "./gitRunner";
import type { Submodule } from "./types";

/**
 * Submodule listing, the read half of lazygit's submodule surface
 * (pkg/commands/git_commands/submodule.go @080da5c). Two spawns: the
 * `.gitmodules` config (name/path/url) joined by path with `git submodule
 * status` (state prefix + recorded sha). We read the config through git's
 * own parser (`config --file --get-regexp -z`) rather than hand-parsing the
 * file — robust against quoting, and a missing `.gitmodules` is simply exit 1
 * = no submodules. Any failure yields [] so the panel and its guards stay
 * inert, exactly as before this feature existed.
 *
 * Nested submodules are NOT flattened: this lists only the current root's
 * `.gitmodules`. A parent submodule is reached by ENTERING it (the re-rooted
 * App shows its own tab), so every mutation stays single-repo — a deliberate
 * divergence from lazygit's recursive flattened list.
 */
export async function loadSubmodules(root: string): Promise<Submodule[]> {
  // Cheap fs probe first: the overwhelmingly common case is no `.gitmodules`
  // at all, and a plain refresh must not pay a git subprocess for it (that
  // extra spawn measurably shifts timing-sensitive flows under load).
  if (!fs.existsSync(path.join(root, ".gitmodules"))) {
    return [];
  }
  let config: string;
  try {
    // Accept exit 1: no `.gitmodules`, or it defines no submodule sections.
    config = await runGitText(
      ["config", "-z", "--file", ".gitmodules", "--get-regexp", "^submodule\\."],
      { cwd: root, acceptExitCodes: [0, 1] },
    );
  } catch {
    return [];
  }

  // Records are NUL-separated; each is `submodule.<name>.<key>\n<value>`. The
  // name may contain dots (and slashes), so strip the LAST `.path`/`.url`
  // suffix rather than splitting on the first dot.
  const byName = new Map<string, { name: string; path?: string; url?: string }>();
  const order: string[] = [];
  for (const record of config.split("\0")) {
    if (record === "") {
      continue;
    }
    const newline = record.indexOf("\n");
    if (newline < 0) {
      continue;
    }
    const key = record.slice(0, newline);
    const value = record.slice(newline + 1);
    if (!key.startsWith("submodule.")) {
      continue;
    }
    const rest = key.slice("submodule.".length);
    let field: "path" | "url";
    let name: string;
    if (rest.endsWith(".path")) {
      field = "path";
      name = rest.slice(0, -".path".length);
    } else if (rest.endsWith(".url")) {
      field = "url";
      name = rest.slice(0, -".url".length);
    } else {
      continue; // branch/update/etc — not modeled.
    }
    let entry = byName.get(name);
    if (!entry) {
      entry = { name };
      byName.set(name, entry);
      order.push(name);
    }
    entry[field] = value;
  }

  // The overwhelmingly common case is no submodules at all: skip the second
  // spawn entirely so a plain refresh pays only the `.gitmodules` probe.
  if (order.length === 0) {
    return [];
  }

  // `git submodule status` prefix+sha per PATH. Never throws on odd lines.
  let statusByPath = new Map<string, { prefix: string; sha: string }>();
  try {
    const raw = await runGitText(["submodule", "status"], { cwd: root });
    statusByPath = parseSubmoduleStatus(raw);
  } catch {
    // Leave every entry uninitialized — the config alone still lists them.
  }

  const submodules: Submodule[] = [];
  for (const name of order) {
    const entry = byName.get(name)!;
    if (entry.path === undefined) {
      continue; // A section without a path is not a usable submodule.
    }
    const status = statusByPath.get(entry.path);
    submodules.push({
      name,
      path: entry.path,
      url: entry.url ?? "",
      state: stateFromPrefix(status?.prefix),
      sha: status?.sha ?? "",
    });
  }
  return submodules;
}

/** Lines look like `<prefix><sha> <path> (<describe>)`; keyed by path. */
function parseSubmoduleStatus(raw: string): Map<string, { prefix: string; sha: string }> {
  const map = new Map<string, { prefix: string; sha: string }>();
  for (const line of raw.split("\n")) {
    if (line === "") {
      continue;
    }
    const prefix = line[0] ?? " ";
    const afterPrefix = line.slice(1);
    const space = afterPrefix.indexOf(" ");
    if (space < 0) {
      continue;
    }
    const sha = afterPrefix.slice(0, space);
    // The remainder is `<path>` or `<path> (<describe>)`; the describe group
    // is always the trailing parenthesized run.
    const path = afterPrefix.slice(space + 1).replace(/ \([^)]*\)$/, "");
    if (path !== "") {
      map.set(path, { prefix, sha });
    }
  }
  return map;
}

function stateFromPrefix(prefix: string | undefined): Submodule["state"] {
  switch (prefix) {
    case " ":
      return "clean";
    case "+":
      return "modified";
    case "U":
      return "conflict";
    default:
      // "-" (or no status line at all): not initialized.
      return "uninitialized";
  }
}
