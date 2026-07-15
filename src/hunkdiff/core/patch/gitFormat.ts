// Vendored from hunk (https://github.com/modem-dev/hunk, MIT) at 059dd13; local changes marked STAGE:.
/**
 * Helpers for normalizing Git-format patch syntax.
 *
 * These helpers are not tied to Git repositories: Jujutsu and other VCS backends can emit
 * the same `diff --git` patch format, so the app loader and public OpenTUI API share them.
 */

/**
 * Canonicalize Git-format patch headers into the `a/` and `b/` side prefixes Pierre expects.
 *
 * This covers patch text produced outside Hunk's controlled VCS commands, where user config or
 * another tool may emit noprefix, mnemonic-prefix, or quoted `diff --git` paths. Rewrites are
 * intentionally limited to each file header block and stop after the `+++ ` file header so hunk
 * body lines that merely look like file headers are preserved verbatim.
 */
type GitHeaderRewriteMode = "add" | "strip";

export function normalizeGitPatchPrefixes(patchText: string) {
  if (!patchText.includes("diff --git ")) {
    return patchText;
  }

  const lines = patchText.split("\n");
  const normalizedLines: string[] = [];
  let blockLines: string[] = [];

  const flushBlock = () => {
    if (blockLines.length === 0) {
      return;
    }

    for (const line of rewriteGitPatchBlock(blockLines)) {
      normalizedLines.push(line);
    }
    blockLines = [];
  };

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      flushBlock();
      blockLines.push(line);
      continue;
    }

    if (blockLines.length > 0) {
      blockLines.push(line);
    } else {
      normalizedLines.push(line);
    }
  }

  flushBlock();
  return normalizedLines.join("\n");
}

/** Rewrite one `diff --git` block, keeping file-header rewrites out of hunk bodies. */
function rewriteGitPatchBlock(blockLines: string[]) {
  const firstLine = blockLines[0];
  if (!firstLine?.startsWith("diff --git ")) {
    return blockLines;
  }

  const result = rewriteGitDiffHeader(firstLine, blockLines);
  let blockRewriteMode = result.rewriteMode;

  const rewrittenLines = [result.line];

  for (const line of blockLines.slice(1)) {
    if (blockRewriteMode && line.startsWith("--- ")) {
      rewrittenLines.push(rewriteUnifiedFileLine(line, "--- ", "a/", blockRewriteMode));
      continue;
    }

    if (blockRewriteMode && line.startsWith("+++ ")) {
      const rewriteMode = blockRewriteMode;
      blockRewriteMode = null;
      rewrittenLines.push(rewriteUnifiedFileLine(line, "+++ ", "b/", rewriteMode));
      continue;
    }

    rewrittenLines.push(line);
  }

  return rewrittenLines;
}

/** Detect prefixed/noprefix `diff --git` lines and rewrite them into Pierre's `a/X b/Y` form. */
function rewriteGitDiffHeader(
  line: string,
  blockLines: string[],
): {
  line: string;
  rewriteMode: GitHeaderRewriteMode | null;
} {
  const rest = line.slice("diff --git ".length).trimEnd();

  const quotedMatch = rest.match(/^"((?:\\.|[^"\\])*)" "((?:\\.|[^"\\])*)"$/);
  if (quotedMatch) {
    // STAGE: decode the escapes, not just the quotes (see unquoteGitPath).
    const oldPath = unquoteGitPath(quotedMatch[1] ?? "");
    const newPath = unquoteGitPath(quotedMatch[2] ?? "");
    const pair = canonicalizeGitPathPair(oldPath, newPath, blockLines);
    // Pierre's git header parser does not currently handle the quoted `"a/..." "b/..."`
    // form, so canonicalize quoted paths to the unquoted form even when prefixes exist.
    return { line: `diff --git ${pair.oldPath} ${pair.newPath}`, rewriteMode: pair.rewriteMode };
  }

  const tokens = rest.split(" ");

  if (tokens.length >= 2 && tokens.length % 2 === 0) {
    const half = tokens.length / 2;
    const firstHalf = tokens.slice(0, half).join(" ");
    const secondHalf = tokens.slice(half).join(" ");
    const knownPair = canonicalizeKnownGitPathPair(firstHalf, secondHalf, blockLines);

    if (knownPair?.changed) {
      return {
        line: `diff --git ${knownPair.oldPath} ${knownPair.newPath}`,
        rewriteMode: knownPair.rewriteMode,
      };
    }

    // Already prefixed: `a/X b/Y` (covers single-token and equally split multi-token paths).
    if (knownPair?.isCanonical) {
      return { line, rewriteMode: null };
    }

    // Non-rename noprefix: identical halves regardless of whether the path contains spaces.
    if (firstHalf === secondHalf && firstHalf.length > 0) {
      return { line: `diff --git a/${firstHalf} b/${secondHalf}`, rewriteMode: "add" };
    }
  }

  // Two-token rename without prefix and without spaces in either path.
  if (tokens.length === 2 && tokens[0] && tokens[1]) {
    return { line: `diff --git a/${tokens[0]} b/${tokens[1]}`, rewriteMode: "add" };
  }

  // Genuinely ambiguous (rename with spaces and no quoting). Leave untouched and let the
  // parser surface the existing failure rather than guess at the path split.
  return { line, rewriteMode: null };
}

const GIT_MNEMONIC_PREFIXES = new Set(["c", "i", "o", "w", "1", "2"]);

/** Return one Git mnemonic side prefix from a path, if present. */
function splitGitMnemonicPrefix(path: string) {
  const [prefix, ...rest] = path.split("/");
  if (!prefix || rest.length === 0 || !GIT_MNEMONIC_PREFIXES.has(prefix)) {
    return null;
  }

  return { prefix, path: rest.join("/") };
}

// STAGE: git C-quotes header paths that contain backslashes, quotes, control
// characters, or (under core.quotePath) non-ASCII bytes as octal escapes.
// Upstream stripped the quotes but left the escapes ENCODED, so a file named
// back\slash.txt rendered as back\\slash.txt and café.txt as caf\303\251.txt.
// Decode git's quote.c escape set into real characters; octal escapes are
// UTF-8 BYTES, so they collect into a buffer decoded at the end (raw
// multibyte characters — quotePath=off — ride through as their own bytes).
const GIT_PATH_ESCAPES: Record<string, number> = {
  "\\": 0x5c,
  '"': 0x22,
  a: 0x07,
  b: 0x08,
  f: 0x0c,
  n: 0x0a,
  r: 0x0d,
  t: 0x09,
  v: 0x0b,
};

// Decoded paths are spliced back into LINE-ORIENTED header text: a raw
// newline/CR would split the header, and a raw tab collides with the
// `--- path<TAB>timestamp` field separator. Those bytes stay as their
// visible escape text (matching synthesizeAddedFilePatch's newline rule);
// everything else decodes to the real character.
const LINE_HAZARD_ESCAPES: Record<number, string> = {
  0x0a: "\\n",
  0x0d: "\\r",
  0x09: "\\t",
};

function unquoteGitPath(inner: string): string {
  if (!inner.includes("\\")) {
    return inner;
  }
  const encoder = new TextEncoder();
  const bytes: number[] = [];
  const pushByte = (byte: number) => {
    const hazard = LINE_HAZARD_ESCAPES[byte];
    if (hazard !== undefined) {
      bytes.push(...encoder.encode(hazard));
    } else {
      bytes.push(byte);
    }
  };
  for (let index = 0; index < inner.length; index += 1) {
    if (inner[index] !== "\\") {
      // Copy the FULL code point — indexing would split surrogate pairs.
      const char = String.fromCodePoint(inner.codePointAt(index)!);
      bytes.push(...encoder.encode(char));
      index += char.length - 1;
      continue;
    }
    const next = inner[index + 1] ?? "";
    const mapped = GIT_PATH_ESCAPES[next];
    if (mapped !== undefined) {
      pushByte(mapped);
      index += 1;
    } else if (next >= "0" && next <= "7") {
      // Octal byte: up to three digits. Non-UTF-8 sequences decode lossily
      // to U+FFFD (display-only path; core panels carry the exact bytes).
      let end = index + 1;
      while (end < index + 4 && inner[end]! >= "0" && inner[end]! <= "7") {
        end += 1;
      }
      pushByte(Number.parseInt(inner.slice(index + 1, end), 8) & 0xff);
      index = end - 1;
    } else {
      // Unknown escape: keep it verbatim rather than guessing.
      bytes.push(0x5c);
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** Remove Git's outer quotes from one path-like metadata value. */
function stripGitPathQuotes(path: string) {
  const inner = path.match(/^"((?:\\.|[^"\\])*)"$/)?.[1];
  // STAGE: decode the escapes, not just the quotes (see unquoteGitPath).
  return inner !== undefined ? unquoteGitPath(inner) : path;
}

/** Return rename metadata, which Git writes without mnemonic side prefixes. */
function findRenameMetadata(blockLines: string[]) {
  const oldPath = blockLines.find((line) => line.startsWith("rename from "));
  const newPath = blockLines.find((line) => line.startsWith("rename to "));

  if (!oldPath || !newPath) {
    return null;
  }

  return {
    oldPath: stripGitPathQuotes(oldPath.slice("rename from ".length)),
    newPath: stripGitPathQuotes(newPath.slice("rename to ".length)),
  };
}

/** Return a path with the expected Git side prefix while avoiding double-prefixing. */
function withGitPrefix(path: string, prefix: "a/" | "b/") {
  return path.startsWith(prefix) ? path : `${prefix}${path}`;
}

/** Decide whether a mnemonic-looking path pair is real mnemonic output or a noprefix rename. */
function shouldStripMnemonicPair(oldPath: string, newPath: string, blockLines: string[]) {
  const oldMnemonic = splitGitMnemonicPrefix(oldPath);
  const newMnemonic = splitGitMnemonicPrefix(newPath);

  if (!oldMnemonic || !newMnemonic || oldMnemonic.prefix === newMnemonic.prefix) {
    return null;
  }

  const rename = findRenameMetadata(blockLines);
  if (!rename) {
    return true;
  }

  if (rename.oldPath === oldPath && rename.newPath === newPath) {
    return false;
  }

  if (rename.oldPath === oldMnemonic.path && rename.newPath === newMnemonic.path) {
    return true;
  }

  return true;
}

/** Convert already-prefixed or mnemonic-prefixed path pairs into Pierre's canonical shape. */
function canonicalizeKnownGitPathPair(oldPath: string, newPath: string, blockLines: string[]) {
  const oldMnemonic = splitGitMnemonicPrefix(oldPath);
  const newMnemonic = splitGitMnemonicPrefix(newPath);
  const isCanonical = oldPath.startsWith("a/") && newPath.startsWith("b/");

  if (isCanonical) {
    return { oldPath, newPath, rewriteMode: "add" as const, changed: false, isCanonical: true };
  }

  if (oldMnemonic && newMnemonic && shouldStripMnemonicPair(oldPath, newPath, blockLines)) {
    return {
      oldPath: `a/${oldMnemonic.path}`,
      newPath: `b/${newMnemonic.path}`,
      rewriteMode: "strip" as const,
      changed: true,
      isCanonical: false,
    };
  }

  return null;
}

/** Convert one quoted `diff --git` path pair into Pierre's canonical side-prefix shape. */
function canonicalizeGitPathPair(oldPath: string, newPath: string, blockLines: string[]) {
  return (
    canonicalizeKnownGitPathPair(oldPath, newPath, blockLines) ?? {
      oldPath: withGitPrefix(oldPath, "a/"),
      newPath: withGitPrefix(newPath, "b/"),
      rewriteMode: "add" as const,
      changed: true,
      isCanonical: false,
    }
  );
}

/** Insert the canonical `a/` or `b/` prefix on a unified-diff header that is missing it. */
function rewriteUnifiedFileLine(
  line: string,
  marker: "--- " | "+++ ",
  prefix: "a/" | "b/",
  mode: GitHeaderRewriteMode,
) {
  const path = line.slice(marker.length);
  const quotedPath = path.match(/^"((?:\\.|[^"\\])*)"(.*)$/);
  // STAGE: decode the escapes, not just the quotes (see unquoteGitPath).
  const pathName = quotedPath?.[1] !== undefined ? unquoteGitPath(quotedPath[1]) : path;
  const suffix = quotedPath?.[2] ?? "";

  if (pathName === "/dev/null" || pathName.startsWith("/dev/null\t")) {
    return line;
  }

  const normalizedPath =
    mode === "strip" ? (splitGitMnemonicPrefix(pathName)?.path ?? pathName) : pathName;

  return `${marker}${withGitPrefix(normalizedPath, prefix)}${suffix}`;
}
