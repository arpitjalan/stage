/**
 * Rank `candidates` against a typed `query` into three tiers — prefix match,
 * then substring match, then fuzzy subsequence (the query's chars appear in
 * order, not necessarily adjacent) — case-insensitive, corpus order preserved
 * within each tier, each candidate placed by its BEST tier only. An empty or
 * whitespace-only query returns the corpus unchanged.
 *
 * No scoring library: the tier IS the whole ranking. Powers the typeahead modal.
 */
export function filterTypeahead(candidates: string[], query: string): string[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") {
    return candidates;
  }
  const prefix: string[] = [];
  const substring: string[] = [];
  const subsequence: string[] = [];
  for (const candidate of candidates) {
    const hay = candidate.toLowerCase();
    if (hay.startsWith(needle)) {
      prefix.push(candidate);
    } else if (hay.includes(needle)) {
      substring.push(candidate);
    } else if (isSubsequence(needle, hay)) {
      subsequence.push(candidate);
    }
  }
  return [...prefix, ...substring, ...subsequence];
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
