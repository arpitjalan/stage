/**
 * Split raw git output into records and fields — the shared shape of the
 * branches / commits / stash parsers. Empty records are dropped, and one
 * leading newline is trimmed per record (NUL-record formats still get git's
 * newline between entries, which lands at the start of the next record).
 */
export function parseDelimited(raw: string, recordSep: string, fieldSep: string): string[][] {
  return raw
    .split(recordSep)
    .map((record) => (record.startsWith("\n") ? record.slice(1) : record))
    .filter(Boolean)
    .map((record) => record.split(fieldSep));
}
