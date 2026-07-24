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
   *  none found falls back to the repo root. Also the marker set
   *  resolveServerForFile reads for the deno/tsserver exclusion. */
  rootMarkers: string[];
  /** Tiered workspace walk (resolveWorkspaceRoot ONLY — resolveServerForFile
   *  keeps reading the flat rootMarkers): highest-priority tier first. The walk
   *  finds the nearest dir with a tier-1 marker; failing every dir, it retries
   *  the whole climb for tier 2; etc.; no tier hits → the repo root. This lets a
   *  per-package tsconfig outrank a nearer bare package.json without its own
   *  config, which a single flat list (nearest-dir-wins) cannot express. Absent
   *  = the flat rootMarkers walk (rust/go/etc. unchanged). */
  rootMarkerTiers?: string[][];
  /** Spawn argv; argv[0] is resolved through Bun.which (PATH discovery). */
  command: string[];
  /** rust-analyzer runs build scripts / proc-macros on load — a trust confirm
   *  gates the first spawn (session-scoped). Absent = analyzes text only. */
  executesCode?: boolean;
}

/**
 * The server table. The LSP languageId sent on didOpen is derived from the
 * extension at the call site; these ids are stage-internal (client keys, trust,
 * config overrides).
 *
 * Extension sets are NO LONGER disjoint: deno and typescript both claim the
 * ts-family, so ORDER is meaningful — deno comes FIRST, and serverForFile's
 * extension-only answer for a ts-family file is deno. Production resolution does
 * NOT go through serverForFile: it uses lspClient.resolveServerForFile, which
 * collects every candidate and walks deno.json/tsconfig.json markers to pick
 * (opencode's rule: a deno.json EXCLUDES tsserver). serverForFile stays for the
 * availability summary (which reports binaries, not per-file resolution).
 */
export const LSP_SERVERS: LspServerDef[] = [
  {
    // Deno before typescript: candidate collection yields [deno, typescript] so
    // resolveServerForFile's deno-marker-first walk reads naturally.
    id: "deno",
    extensions: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"],
    rootMarkers: ["deno.json", "deno.jsonc"],
    command: ["deno", "lsp"],
  },
  {
    id: "typescript",
    extensions: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"],
    // Flat markers (resolveServerForFile / the deno exclusion) stay unchanged.
    rootMarkers: ["tsconfig.json", "jsconfig.json", "package.json"],
    // Tiered workspace root (resolveWorkspaceRoot): a per-package tsconfig wins
    // (tsserver wants per-tsconfig roots), else the workspace lockfile dir, else
    // a bare package.json, else the repo root — so a nested package.json without
    // its own tsconfig/lockfile does not spawn a redundant root.
    rootMarkerTiers: [
      ["tsconfig.json", "jsconfig.json"],
      ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb"],
      ["package.json"],
    ],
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
  {
    id: "clangd",
    extensions: [".c", ".h", ".cpp", ".hpp", ".cc", ".hh", ".cxx", ".m", ".mm"],
    rootMarkers: ["compile_commands.json", "compile_flags.txt", ".clangd"],
    command: ["clangd"],
  },
  {
    id: "zig",
    extensions: [".zig", ".zon"],
    rootMarkers: ["build.zig"],
    command: ["zls"],
  },
  {
    id: "lua",
    extensions: [".lua"],
    rootMarkers: [".luarc.json", ".luarc.jsonc"],
    command: ["lua-language-server"],
  },
  {
    // No repo-level marker in wide use — the workspace walk falls back to the
    // repo root.
    id: "bash",
    extensions: [".sh", ".bash"],
    rootMarkers: [],
    command: ["bash-language-server", "start"],
  },
  {
    id: "ruby",
    extensions: [".rb", ".rake", ".gemspec"],
    rootMarkers: ["Gemfile", ".ruby-version"],
    command: ["ruby-lsp"],
  },
  {
    // sourcekit-lsp drives background indexing that can run SwiftPM
    // plugins/macros — the trust confirm gates the first spawn.
    id: "swift",
    extensions: [".swift"],
    rootMarkers: ["Package.swift"],
    command: ["sourcekit-lsp"],
    executesCode: true,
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
  if (/\.(c|h)$/.test(lower)) {
    return "c";
  }
  if (/\.(cpp|hpp|cc|hh|cxx)$/.test(lower)) {
    return "cpp";
  }
  if (/\.(m|mm)$/.test(lower)) {
    return "objective-c";
  }
  if (/\.(zig|zon)$/.test(lower)) {
    return "zig";
  }
  if (lower.endsWith(".lua")) {
    return "lua";
  }
  if (/\.(sh|bash)$/.test(lower)) {
    return "shellscript";
  }
  if (/\.(rb|rake|gemspec)$/.test(lower)) {
    return "ruby";
  }
  if (lower.endsWith(".swift")) {
    return "swift";
  }
  return "plaintext";
}
