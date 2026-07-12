// Vendored from hunk (https://github.com/modem-dev/hunk, MIT) at 059dd13; local changes marked CHUNK:.
// CHUNK: inline agent-note test cases excised (agent notes feature removed); the hunk-anchor test remains
import { describe, expect, test } from "bun:test";
import { parseDiffFromFile } from "@pierre/diffs";
import type { DiffFile } from "../../core/types";
import type { PlannedReviewRow } from "./reviewRenderPlan";
import { resolveTheme } from "../themes";

const { buildSplitRows } = await import("./pierre");
const { buildReviewRenderPlan } = await import("./reviewRenderPlan");

function lines(...values: string[]) {
  return `${values.join("\n")}\n`;
}

function createDiffFile(id: string, path: string, before: string, after: string): DiffFile {
  const metadata = parseDiffFromFile(
    {
      name: path,
      contents: before,
      cacheKey: `${id}:before`,
    },
    {
      name: path,
      contents: after,
      cacheKey: `${id}:after`,
    },
    { context: 3 },
    true,
  );

  let additions = 0;
  let deletions = 0;
  for (const hunk of metadata.hunks) {
    for (const content of hunk.hunkContent) {
      if (content.type === "change") {
        additions += content.additions;
        deletions += content.deletions;
      }
    }
  }

  return {
    id,
    path,
    patch: "",
    language: "typescript",
    stats: { additions, deletions },
    metadata,
    // CHUNK: agent field excised from DiffFile (agent notes feature removed)
  };
}

describe("review render plan", () => {
  test("assigns hunk anchor ids from the first visible row for every hunk when hunk headers are hidden", () => {
    const theme = resolveTheme("github-dark-default", null);
    const file = createDiffFile(
      "beta",
      "beta.ts",
      lines(
        "export const line1 = 1;",
        "export const line2 = 2;",
        "export const line3 = 3;",
        "export const line4 = 4;",
        "export const line5 = 5;",
        "export const line6 = 6;",
        "export const line7 = 7;",
        "export const line8 = 8;",
        "export const line9 = 9;",
        "export const line10 = 10;",
        "export const line11 = 11;",
        "export const line12 = 12;",
      ),
      lines(
        "export const line1 = 1;",
        "export const line2 = 200;",
        "export const line3 = 3;",
        "export const line4 = 4;",
        "export const line5 = 5;",
        "export const line6 = 6;",
        "export const line7 = 7;",
        "export const line8 = 8;",
        "export const line9 = 9;",
        "export const line10 = 10;",
        "export const line11 = 1100;",
        "export const line12 = 12;",
      ),
    );
    const rows = buildSplitRows(file, null, theme);
    const plannedRows = buildReviewRenderPlan({
      fileId: file.id,
      rows,
      selectedHunkIndex: 0,
      showHunkHeaders: false,
    });

    const anchorRows = plannedRows.filter(
      (row): row is PlannedReviewRow => row.kind === "diff-row" && row.anchorId !== undefined,
    );

    expect(anchorRows).toHaveLength(2);
    expect(anchorRows.map((row) => row.anchorId)).toEqual([
      `diff-hunk:${file.id}:0`,
      `diff-hunk:${file.id}:1`,
    ]);
    expect(anchorRows.every((row) => row.row.type === "split-line")).toBe(true);
  });
});
