import { expect, test } from "bun:test";
import type { ReflogEntry } from "../../core/reflog";
import { buildReflogRows, reflogRowAsCommit } from "./reflogRows";

const entry = (
  sha: string,
  message: string,
  subject = "s",
  shortHash = sha.slice(0, 7),
  parents: string[] = [],
): ReflogEntry => ({ sha, shortHash, subject, parents, message });

test("distinct entries get distinct keys", () => {
  const rows = buildReflogRows([entry("aaaaaaa", "commit: two"), entry("bbbbbbb", "commit: one")]);
  expect(rows[0]!.key).not.toBe(rows[1]!.key);
  expect(new Set(rows.map((row) => row.key)).size).toBe(2);
});

test("duplicate (sha, message) pairs still get unique keys", () => {
  // A checkout ping-pong: same sha AND same reflog message, twice.
  const rows = buildReflogRows([
    entry("aaaaaaa", "checkout: moving from x to y"),
    entry("aaaaaaa", "checkout: moving from x to y"),
  ]);
  expect(rows[0]!.key).not.toBe(rows[1]!.key);
});

test("keys stay stable when a new entry prepends (counted from the oldest end)", () => {
  const before = buildReflogRows([entry("aaaaaaa", "m"), entry("aaaaaaa", "m")]);
  // The reflog grows at the TOP: a fresh action prepends a new row.
  const after = buildReflogRows([
    entry("ccccccc", "new"),
    entry("aaaaaaa", "m"),
    entry("aaaaaaa", "m"),
  ]);
  // The two "aaaaaaa" rows keep the SAME keys across the prepend — the whole
  // point of counting from the oldest end. Top-anchored counting would have
  // renumbered them and stranded selection restore.
  expect(after[1]!.key).toBe(before[0]!.key);
  expect(after[2]!.key).toBe(before[1]!.key);
});

test("key encodes sha, message, and occurrence — oldest occurrence is 0", () => {
  const rows = buildReflogRows([entry("aaaaaaa", "m"), entry("aaaaaaa", "m")]);
  // Oldest end first: the last row is occurrence 0, the newer duplicate is 1.
  expect(rows[1]!.key).toBe("aaaaaaa\0m\0" + "0");
  expect(rows[0]!.key).toBe("aaaaaaa\0m\0" + "1");
});

test("reflogRowAsCommit forwards the real parents so a copied merge picks with -m1", () => {
  // A merge entry has two parents; the adapted Commit must report both, or the
  // cherry-pick omits -m1 and git refuses the merge (128).
  const [row] = buildReflogRows([
    entry("aaaaaaa", "commit (merge): m", "m", "aaaaaaa", ["p1", "p2"]),
  ]);
  expect(reflogRowAsCommit(row!).parents).toEqual(["p1", "p2"]);
});
