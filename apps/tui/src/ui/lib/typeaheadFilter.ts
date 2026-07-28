/**
 * Rank `items` against a typed `query` into three tiers — prefix match, then
 * substring match, then fuzzy subsequence (the query's chars appear in order,
 * not necessarily adjacent) — case-insensitive, corpus order preserved within
 * each tier, each item placed by its BEST tier only. An empty or
 * whitespace-only query returns the corpus unchanged.
 *
 * No scoring library: the tier IS the whole ranking. Powers the typeahead modal.
 *
 * Generic over the item so multi-column ROWS rank as themselves against their
 * own filter text — mapping rows down to strings and back would merge two rows
 * that share one filter text (two repos both named `repo`).
 */
export function rankTypeahead<T>(items: T[], query: string, key: (item: T) => string): T[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") {
    return items;
  }
  const prefix: T[] = [];
  const substring: T[] = [];
  const subsequence: T[] = [];
  for (const item of items) {
    const hay = key(item).toLowerCase();
    if (hay.startsWith(needle)) {
      prefix.push(item);
    } else if (hay.includes(needle)) {
      substring.push(item);
    } else if (isSubsequence(needle, hay)) {
      subsequence.push(item);
    }
  }
  return [...prefix, ...substring, ...subsequence];
}

/** rankTypeahead over a plain string corpus, where a candidate IS its own key. */
export function filterTypeahead(candidates: string[], query: string): string[] {
  return rankTypeahead(candidates, query, (candidate) => candidate);
}

/** Every char of `needle` appears in `hay` in order (gaps allowed). */
function isSubsequence(needle: string, hay: string): boolean {
  let index = 0;
  for (const char of hay) {
    if (char === needle[index]) {
      index += 1;
      if (index === needle.length) {
        return true;
      }
    }
  }
  return index === needle.length;
}
