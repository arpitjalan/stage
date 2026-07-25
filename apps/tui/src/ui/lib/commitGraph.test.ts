import { describe, expect, test } from "bun:test";
import type { Commit } from "../../core/types";
import { getPipeSets, graphRowText, mergeGraphRow, renderGraphRows, STARTS } from "./commitGraph";

const commit = (hash: string, parents: string[]): Commit => ({
  hash,
  shortHash: hash,
  date: "",
  subject: "",
  parents,
  author: "author",
});

/** Render like lazygit's graph_test.go: "<hash> <graph>", right-trimmed. */
function render(commits: Commit[], selectedHash: string | null = null): string[] {
  const rows = renderGraphRows(getPipeSets(commits), commits, selectedHash);
  return rows.map((row, i) => `${commits[i]!.hash} ${graphRowText(row)}`.trimEnd());
}

/**
 * All nine RenderCommitGraph cases from lazygit's graph_test.go @080da5c,
 * verbatim — the port must reproduce every line. Hashes are single letters;
 * expected text is exactly lazygit's (hash, space, trimmed graph row).
 */
const LAZYGIT_CASES: Array<{
  name: string;
  commits: Array<[string, string[]]>;
  expected: string[];
}> = [
  {
    name: "with some merges",
    commits: [
      ["1", ["2"]],
      ["2", ["3"]],
      ["3", ["4"]],
      ["4", ["5", "7"]],
      ["7", ["5"]],
      ["5", ["8"]],
      ["8", ["9"]],
      ["9", ["A", "B"]],
      ["B", ["D"]],
      ["D", ["D"]],
      ["A", ["E"]],
      ["E", ["F"]],
      ["F", ["D"]],
      ["D", ["G"]],
    ],
    expected: [
      "1 ○",
      "2 ○",
      "3 ○",
      "4 ◎─╮",
      "7 │ ○",
      "5 ○─╯",
      "8 ○",
      "9 ◎─╮",
      "B │ ○",
      "D │ ○",
      "A ○ │",
      "E ○ │",
      "F ○ │",
      "D ○─╯",
    ],
  },
  {
    name: "with a path that has room to move to the left",
    commits: [
      ["1", ["2"]],
      ["2", ["3", "4"]],
      ["4", ["3", "5"]],
      ["3", ["5"]],
      ["5", ["6"]],
      ["6", ["7"]],
    ],
    expected: ["1 ○", "2 ◎─╮", "4 │ ◎─╮", "3 ○─╯ │", "5 ○───╯", "6 ○"],
  },
  {
    name: "with a new commit",
    commits: [
      ["1", ["2"]],
      ["2", ["3", "4"]],
      ["4", ["3", "5"]],
      ["Z", ["Z"]],
      ["3", ["5"]],
      ["5", ["6"]],
      ["6", ["7"]],
    ],
    expected: ["1 ○", "2 ◎─╮", "4 │ ◎─╮", "Z │ │ │ ○", "3 ○─╯ │ │", "5 ○───╯ │", "6 ○ ╭───╯"],
  },
  {
    name: "with a path that has room to move to the left and continues",
    commits: [
      ["1", ["2"]],
      ["2", ["3", "4"]],
      ["3", ["5", "4"]],
      ["5", ["7", "8"]],
      ["4", ["7"]],
      ["7", ["11"]],
    ],
    expected: ["1 ○", "2 ◎─╮", "3 ◎─│─╮", "5 ◎─│─│─╮", "4 │ ○─╯ │", "7 ○─╯ ╭─╯"],
  },
  {
    name: "with a path that has room to move to the left and continues (2)",
    commits: [
      ["1", ["2"]],
      ["2", ["3", "4"]],
      ["3", ["5", "4"]],
      ["5", ["7", "8"]],
      ["7", ["4", "A"]],
      ["4", ["B"]],
      ["B", ["C"]],
    ],
    expected: ["1 ○", "2 ◎─╮", "3 ◎─│─╮", "5 ◎─│─│─╮", "7 ◎─│─│─│─╮", "4 ○─┴─╯ │ │", "B ○ ╭───╯ │"],
  },
  {
    name: "with a path that has room to move to the left and continues (2b)",
    commits: [
      ["1", ["2"]],
      ["2", ["3", "4"]],
      ["3", ["5", "4"]],
      ["5", ["7", "8"]],
      ["7", ["4", "A"]],
      ["4", ["B"]],
      ["B", ["C"]],
      ["C", ["D"]],
    ],
    expected: [
      "1 ○",
      "2 ◎─╮",
      "3 ◎─│─╮",
      "5 ◎─│─│─╮",
      "7 ◎─│─│─│─╮",
      "4 ○─┴─╯ │ │",
      "B ○ ╭───╯ │",
      "C ○ │ ╭───╯",
    ],
  },
  {
    name: "with a path that has room to move to the left and continues (3)",
    commits: [
      ["1", ["2", "3"]],
      ["3", ["2"]],
      ["2", ["4", "5"]],
      ["4", ["6", "7"]],
      ["6", ["8"]],
    ],
    expected: ["1 ◎─╮", "3 │ ○", "2 ◎─│", "4 ◎─│─╮", "6 ○ │ │"],
  },
  {
    name: "new merge path fills gap before continuing path on right",
    commits: [
      ["1", ["2", "3", "4", "5"]],
      ["4", ["2"]],
      ["2", ["A"]],
      ["A", ["6", "B"]],
      ["B", ["C"]],
    ],
    expected: ["1 ◎─┬─┬─╮", "4 │ │ ○ │", "2 ○─│─╯ │", "A ◎─│─╮ │", "B │ │ ○ │"],
  },
  {
    name: "with a path that has room to move to the left and continues (4)",
    commits: [
      ["1", ["2"]],
      ["2", ["3", "4"]],
      ["3", ["5", "4"]],
      ["5", ["7", "G"]],
      ["7", ["8", "A"]],
      ["8", ["4", "E"]],
      ["4", ["B"]],
      ["B", ["C"]],
      ["C", ["D"]],
      ["D", ["F"]],
    ],
    expected: [
      "1 ○",
      "2 ◎─╮",
      "3 ◎─│─╮",
      "5 ◎─│─│─╮",
      "7 ◎─│─│─│─╮",
      "8 ◎─│─│─│─│─╮",
      "4 ○─┴─╯ │ │ │",
      "B ○ ╭───╯ │ │",
      "C ○ │ ╭───╯ │",
      "D ○ │ │ ╭───╯",
    ],
  },
];

describe("commit graph geometry (lazygit graph_test.go parity)", () => {
  for (const { name, commits, expected } of LAZYGIT_CASES) {
    test(name, () => {
      expect(render(commits.map(([hash, parents]) => commit(hash, parents)))).toEqual(expected);
    });
  }
});

describe("graph invariants", () => {
  test("every row has exactly one commit glyph; merges get ◎", () => {
    for (const { commits: opts } of LAZYGIT_CASES) {
      const commits = opts.map(([hash, parents]) => commit(hash, parents));
      const rows = renderGraphRows(getPipeSets(commits), commits, null);
      rows.forEach((row, i) => {
        const glyphs = row.filter((cell) => cell.char === "○" || cell.char === "◎");
        expect(glyphs).toHaveLength(1);
        const expected = commits[i]!.parents.length > 1 ? "◎" : "○";
        expect(glyphs[0]!.char).toBe(expected);
      });
    }
  });

  test("a linear history renders a single unbroken lane", () => {
    const commits = [commit("a", ["b"]), commit("b", ["c"]), commit("c", [])];
    expect(render(commits)).toEqual(["a ○", "b ○", "c ○"]);
  });

  test("an empty list renders nothing", () => {
    expect(getPipeSets([])).toEqual([]);
    expect(renderGraphRows([], [], null)).toEqual([]);
  });

  test("the window cut is honest: a parent beyond the last row keeps its stem", () => {
    // Merge whose second parent never appears (fell off the -n window): its
    // pipe continues to the final row instead of vanishing.
    const commits = [commit("a", ["b", "x"]), commit("b", ["c"]), commit("c", ["y"])];
    expect(render(commits)).toEqual(["a ◎─╮", "b ○ │", "c ○ │"]);
  });
});

describe("selection highlight", () => {
  test("pipes sourced from the selected commit are highlighted", () => {
    // Select b mid-graph: its own pipe lights up, a's passing pipe does not.
    const commits = [commit("a", ["b", "c"]), commit("b", ["c"]), commit("c", [])];
    const rows = renderGraphRows(getPipeSets(commits), commits, "b");
    // Row 0 (commit a): nothing here is sourced from b.
    expect(rows[0]!.some((cell) => cell.highlight)).toBe(false);
    // Row 1 (commit b, "○ │"): b's glyph highlights…
    const bCommitCell = rows[1]!.find((cell) => cell.char === "○");
    expect(bCommitCell!.highlight).toBe(true);
    // …while a's second-parent pipe passing beside it keeps its own color.
    const passingPipe = rows[1]!.find((cell) => cell.char === "│");
    expect(passingPipe!.highlight).toBe(false);
    // Row 2 (commit c): b sits DIRECTLY above c, so the contiguous-rows
    // suppression kicks in — b→c is a straight drop and c must not light up.
    const cCommitCell = rows[2]!.find((cell) => cell.char === "○");
    expect(cCommitCell!.highlight).toBe(false);
  });

  test("a non-contiguous terminating pipe highlights the commit it lands on", () => {
    // Selecting the merge commit a: its second-parent pipe travels past b and
    // terminates into c two rows down — c's glyph takes the highlight
    // (lazygit's setStyle-on-commitPos rule; no suppression, b is between).
    const commits = [commit("a", ["b", "c"]), commit("b", ["c"]), commit("c", [])];
    const rows = renderGraphRows(getPipeSets(commits), commits, "a");
    const cCommitCell = rows[2]!.find((cell) => cell.char === "○");
    expect(cCommitCell!.highlight).toBe(true);
  });

  test("no highlight bleed between two contiguous rows (lazygit's rule)", () => {
    const commits = [commit("a", ["b"]), commit("b", ["c"]), commit("c", [])];
    const rows = renderGraphRows(getPipeSets(commits), commits, "a");
    // a→b is a straight drop: row 1 (commit b) must NOT highlight its glyph.
    expect(rows[1]!.some((cell) => cell.highlight)).toBe(false);
  });

  test("no selection = no highlight anywhere", () => {
    const commits = [commit("a", ["b", "c"]), commit("b", ["c"]), commit("c", [])];
    const rows = renderGraphRows(getPipeSets(commits), commits, null);
    expect(rows.flat().every((cell) => !cell.highlight)).toBe(true);
  });
});

describe("mergeGraphRow", () => {
  test("merges adjacent same-colored cells and folds spaces", () => {
    const row = [
      { char: "○", author: "a", highlight: false },
      { char: " ", author: "a", highlight: false },
      { char: "│", author: "b", highlight: false },
      { char: " ", author: "b", highlight: false },
    ];
    const spans = mergeGraphRow(row, 99);
    expect(spans).toEqual([
      { text: "○ ", author: "a", highlight: false },
      { text: "│ ", author: "b", highlight: false },
    ]);
  });

  test("caps the row at maxCells", () => {
    const row = Array.from({ length: 10 }, () => ({
      char: "│",
      author: "a",
      highlight: false,
    }));
    const spans = mergeGraphRow(row, 4);
    expect(spans.map((span) => span.text).join("")).toBe("││││");
    expect(mergeGraphRow(row, 0)).toEqual([]);
  });
});

describe("pipe kinds", () => {
  test("kind constants keep lazygit's sort order (TERMINATES < STARTS)", () => {
    // The per-row sort is (toPos, kind); a STARTS sorting before a TERMINATES
    // on the same lane would reorder render precedence.
    expect(STARTS).toBeGreaterThan(0);
  });
});
