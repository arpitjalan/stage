import { describe, expect, test } from "bun:test";
import type { Commit, StatusEntry } from "../core/types";
import { flatFileRows } from "./lib/fileTree";
import { filterPanelItems, NO_FILTERS, type PanelItems } from "./panels";

const entry = (path: string): StatusEntry => ({
  path,
  index: ".",
  worktree: "M",
  isUntracked: false,
  isUnmerged: false,
});

const commit = (shortHash: string, subject: string): Commit => ({
  hash: `${shortHash}0000000000000000000000000000000000`,
  shortHash,
  date: "1 hour ago",
  subject,
  parents: [],
  author: "test",
});

const items: PanelItems = {
  // Flat rows: what the files panel holds whenever a filter is in play.
  files: flatFileRows([entry("src/App.tsx"), entry("src/core/patch.ts"), entry("notes.txt")]),
  worktrees: [],
  submodules: [],
  search: [],
  branches: [],
  remotes: [],
  tags: [],
  commits: [commit("abc1234", "fix the parser"), commit("def5678", "add filtering")],
  reflog: [],
  stash: [],
  explorer: [],
};

describe("filterPanelItems", () => {
  test("empty queries keep the original array identities (memo-friendly)", () => {
    const visible = filterPanelItems(items, NO_FILTERS);
    expect(visible.files).toBe(items.files);
    expect(visible.commits).toBe(items.commits);
  });

  test("case-insensitive substring over the registry's filterText", () => {
    const visible = filterPanelItems(items, { ...NO_FILTERS, files: "APP" });
    expect(visible.files.map((file) => file.path)).toEqual(["src/App.tsx"]);
  });

  test("commits match by short hash and by subject", () => {
    expect(
      filterPanelItems(items, { ...NO_FILTERS, commits: "def56" }).commits.map(
        (item) => item.subject,
      ),
    ).toEqual(["add filtering"]);
    expect(
      filterPanelItems(items, { ...NO_FILTERS, commits: "parser" }).commits.map(
        (item) => item.subject,
      ),
    ).toEqual(["fix the parser"]);
  });

  test("surrounding whitespace in the query is ignored", () => {
    const visible = filterPanelItems(items, { ...NO_FILTERS, files: "  patch " });
    expect(visible.files.map((file) => file.path)).toEqual(["src/core/patch.ts"]);
  });
});
