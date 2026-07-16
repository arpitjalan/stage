import { runGit, runGitText } from "./gitRunner";
import type { Remote } from "./types";

// Remote names come from `git config` keys and ref paths — either way they are
// user-controlled but NUL/newline-free, so the parsers below only need the
// separators git itself emits.

/**
 * Load remotes with their tracking branches, origin first (most likely
 * wanted), then alphabetical — lazygit's order.
 *
 * The inventory comes from local config (`remote.<name>.url|pushurl`), the way
 * lazygit reads it: plumbing keys, locale-independent, and the only source
 * that also carries the URLs. `git remote -v` prose is never parsed. Branches
 * come from one `for-each-ref refs/remotes` pass and attach to their remote by
 * name; stale refs whose remote is gone from config are dropped.
 */
export async function loadRemotes(root: string): Promise<Remote[]> {
  const [remotes, refs] = await Promise.all([remotesFromConfig(root), remoteRefs(root)]);

  // Attach branches by LONGEST matching remote name, not first-slash: git
  // accepts a remote named "a/b" (its refs live under refs/remotes/a/b/…),
  // and the naive split would hand its branches to a remote named "a".
  const byLength = [...remotes].sort((a, b) => b.name.length - a.name.length);
  for (const ref of refs) {
    const owner = byLength.find((remote) => ref.path.startsWith(`${remote.name}/`));
    if (!owner) {
      continue;
    }
    const name = ref.path.slice(owner.name.length + 1);
    // refs/remotes/<remote>/HEAD is the default-branch symref, not a branch.
    if (name === "HEAD") {
      continue;
    }
    owner.branches.push({ name, remote: owner.name, date: ref.date });
  }

  return remotes.sort((a, b) => {
    if (a.name === "origin") {
      return -1;
    }
    if (b.name === "origin") {
      return 1;
    }
    return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  });
}

async function remotesFromConfig(root: string): Promise<Remote[]> {
  // -z: records NUL-separated, key and value split by the FIRST newline —
  // URLs cannot smuggle a separator past the parser. Exit 1 = no remotes.
  // `.+` not lazygit's `[^.]+`: a remote name may contain dots ("my.remote"
  // is legal), and the narrow class would silently drop the remote AND its
  // branches. The end/front peel below disambiguates the suffix regardless.
  const result = await runGit(
    ["config", "--local", "-z", "--get-regexp", String.raw`^remote\..+\.(url|pushurl)$`],
    { cwd: root, acceptExitCodes: [0, 1] },
  );
  const byName = new Map<string, Remote>();
  for (const record of result.stdout.split("\0")) {
    const split = record.indexOf("\n");
    if (split < 0) {
      continue;
    }
    const key = record.slice(0, split);
    const url = record.slice(split + 1);
    // remote.<name>.url — the name may itself contain dots, so the suffix is
    // peeled from the END and the prefix from the front.
    const isPush = key.endsWith(".pushurl");
    const name = key.slice("remote.".length, key.length - (isPush ? ".pushurl" : ".url").length);
    if (!name) {
      continue;
    }
    let remote = byName.get(name);
    if (!remote) {
      remote = { name, urls: [], pushUrls: [], branches: [] };
      byName.set(name, remote);
    }
    (isPush ? remote.pushUrls : remote.urls).push(url);
  }
  return [...byName.values()];
}

/** All refs under refs/remotes, path relative to it, newest commit first.
 *  Deliberate divergence: lazygit defaults remote branches to refname
 *  (alphabetical) order; -committerdate keeps both branch tabs telling the
 *  one sorting story this app has. */
async function remoteRefs(root: string): Promise<Array<{ path: string; date: string }>> {
  const format = "%(refname)%00%(committerdate:relative)";
  const raw = await runGitText(
    ["for-each-ref", "refs/remotes", "--sort=-committerdate", `--format=${format}`],
    { cwd: root },
  );
  const prefix = "refs/remotes/";
  return raw
    .split("\n")
    .flatMap((line) => {
      const [refname = "", date = ""] = line.split("\0");
      return refname.startsWith(prefix) ? [{ path: refname.slice(prefix.length), date }] : [];
    })
    .filter((ref) => ref.path !== "");
}
