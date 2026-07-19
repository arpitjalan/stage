/**
 * The query cap that stands between user input and the native matcher's
 * process-aborting panic (a ≥5460-byte needle; a Rust panic cannot unwind
 * across FFI and aborts uncatchably — worker threads included). Hoisted to its
 * own module so BOTH FFI doorways (fffClient's sync calls and
 * grepWorkerClient's postMessage path) import the same constant: the guard
 * must be structural at every entry, not a convention at one.
 *
 * The cap counts UTF-16 code units (.length) while the native limit is bytes:
 * one code unit encodes to at most 3 UTF-8 bytes, so the load-time check pins
 * cap×3 ≤ limit — raising the cap past 1819 must fail the build, not reopen
 * the abort.
 */
export const MAX_SEARCH_QUERY_LENGTH = 1024;
const NATIVE_NEEDLE_BYTE_LIMIT = 5459;
if (MAX_SEARCH_QUERY_LENGTH * 3 > NATIVE_NEEDLE_BYTE_LIMIT) {
  throw new Error("MAX_SEARCH_QUERY_LENGTH×3 exceeds the native needle byte limit");
}
