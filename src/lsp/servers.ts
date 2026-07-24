/**
 * The language-server table (opencode's Info shape, trimmed to what stage's
 * go-to-definition v1 needs). PATH discovery only — no installer, no download:
 * a server is available iff its argv[0] resolves through Bun.which. Extensions
 * pick the server for a file; rootMarkers drive the nearest-marker workspace
 * walk (lspClient.resolveWorkspaceRoot). This module holds only data, so it
 * imports nothing of stage's.
 */

/** One language server stage knows how to spawn for definition requests. */
export interface LspServerDef {
  /** Stable id, keyed by trust + client maps ("typescript", "rust", …). */
  id: string;
  /** File extensions (with dot) this server handles. */
  extensions: string[];
  /** Nearest-marker workspace walk: file dir → repo root, first hit wins;
   *  none found falls back to the repo root. */
  rootMarkers: string[];
  /** Spawn argv; argv[0] is resolved through Bun.which (PATH discovery). */
  command: string[];
  /** rust-analyzer runs build scripts / proc-macros on load — a trust confirm
   *  gates the first spawn (session-scoped). Absent = analyzes text only. */
  executesCode?: boolean;
}

/**
 * v1 server table. The LSP languageId sent on didOpen is derived from the
 * extension at the call site; these ids are stage-internal (client keys, trust,
 * config overrides). Order matters only for the (currently disjoint) extension
 * sets — first match wins in serverForFile.
 */
export const LSP_SERVERS: LspServerDef[] = [
  {
    id: "typescript",
    extensions: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"],
    rootMarkers: ["tsconfig.json", "jsconfig.json", "package.json"],
    command: ["typescript-language-server", "--stdio"],
  },
  {
    id: "rust",
    extensions: [".rs"],
    rootMarkers: ["Cargo.toml"],
    command: ["rust-analyzer"],
    executesCode: true,
  },
  {
    id: "go",
    extensions: [".go"],
    rootMarkers: ["go.mod", "go.work"],
    command: ["gopls"],
  },
  {
    id: "python",
    extensions: [".py", ".pyi"],
    rootMarkers: ["pyproject.toml", "setup.py", "setup.cfg", "requirements.txt"],
    command: ["pyright-langserver", "--stdio"],
  },
];

/** The server that handles a path, by extension, or null when none does. */
export function serverForFile(filePath: string): LspServerDef | null {
  const lower = filePath.toLowerCase();
  const dot = lower.lastIndexOf(".");
  if (dot < 0) {
    return null;
  }
  const ext = lower.slice(dot);
  return LSP_SERVERS.find((server) => server.extensions.includes(ext)) ?? null;
}

/** The LSP `languageId` for a file, best-effort from its extension. The value
 *  is advisory (servers key off the URI/tsconfig, not this string), so an
 *  unknown extension falls back to "plaintext" rather than refusing. */
export function languageIdForFile(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".tsx")) {
    return "typescriptreact";
  }
  if (lower.endsWith(".jsx")) {
    return "javascriptreact";
  }
  if (/\.(ts|mts|cts)$/.test(lower)) {
    return "typescript";
  }
  if (/\.(js|mjs|cjs)$/.test(lower)) {
    return "javascript";
  }
  if (lower.endsWith(".rs")) {
    return "rust";
  }
  if (lower.endsWith(".go")) {
    return "go";
  }
  if (/\.(py|pyi)$/.test(lower)) {
    return "python";
  }
  return "plaintext";
}
