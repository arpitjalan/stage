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
   *  resolveServerForFile reads to decide which dir selects a server. */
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
  /** A marker for this server means this server and NOTHING else: tsserver on a
   *  Deno project resolves URL imports and globals wrongly, so a wrong answer is
   *  worse than none. resolveServerForFile owns the consequences. Absent =
   *  interchangeable with the other candidates for its extensions. */
  exclusive?: boolean;
}

/**
 * The server table. The LSP languageId sent on didOpen is derived from the
 * extension at the call site; these ids are stage-internal (client keys, trust,
 * config overrides).
 *
 * Extension sets are NOT disjoint — deno/tsgo/typescript all claim the
 * ts-family, ty/python both claim .py — so ORDER here is PREFERENCE order.
 * lspClient.resolveServerForFile is what applies it, and `exclusive` is the one
 * property that overrides it.
 */
export const LSP_SERVERS: LspServerDef[] = [
  {
    id: "deno",
    extensions: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"],
    rootMarkers: ["deno.json", "deno.jsonc"],
    command: ["deno", "lsp"],
    exclusive: true,
  },
  {
    // BEFORE typescript: nothing installs tsgo by accident — no editor bootstrap
    // pulls it in, so a machine that has it has it on purpose, and the reason to
    // want it (a cold spawn on the first g, where tsserver's project load is the
    // whole latency) is exactly stage's usage pattern. `lsp: {"tsgo": false}`
    // opts back out. Markers are IDENTICAL to typescript's, which is what makes
    // the usable-candidate tiebreak between them safe in both directions.
    id: "tsgo",
    extensions: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"],
    rootMarkers: ["tsconfig.json", "jsconfig.json", "package.json"],
    rootMarkerTiers: [
      ["tsconfig.json", "jsconfig.json"],
      ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb"],
      ["package.json"],
    ],
    command: ["tsgo", "--lsp", "--stdio"],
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
    // BEFORE python, for the same reason tsgo precedes typescript: ty is never a
    // transitive install, so its presence is a choice. It is an independent
    // implementation rather than a pyright fork — it reads [tool.ty]/ty.toml and
    // ignores pyrightconfig.json — so a repo that configured pyright's paths can
    // resolve fewer third-party symbols under ty. `lsp: {"ty": false}` opts out.
    // Its markers are a SUPERSET of python's: ty.toml matches where pyright does
    // not, which is why resolveServerForFile pools every non-exclusive candidate
    // for the extension rather than only the ones whose own marker hit.
    id: "ty",
    extensions: [".py", ".pyi"],
    rootMarkers: ["ty.toml", "pyproject.toml", "setup.py", "setup.cfg", "requirements.txt"],
    command: ["ty", "server"],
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
  {
    id: "php",
    extensions: [".php"],
    rootMarkers: ["composer.json"],
    command: ["intelephense", "--stdio"],
  },
  {
    id: "svelte",
    extensions: [".svelte"],
    rootMarkers: ["svelte.config.js", "svelte.config.ts", "package.json"],
    command: ["svelteserver", "--stdio"],
  },
  {
    id: "dart",
    extensions: [".dart"],
    rootMarkers: ["pubspec.yaml"],
    command: ["dart", "language-server", "--protocol=lsp"],
  },
  {
    // No marker in wide use before `terraform init` — the workspace walk falls
    // back to the repo root, which is where terraform-ls wants to be anyway.
    id: "terraform",
    extensions: [".tf", ".tfvars"],
    rootMarkers: [".terraform", "terraform.tfvars"],
    command: ["terraform-ls", "serve"],
  },
  {
    id: "gleam",
    extensions: [".gleam"],
    rootMarkers: ["gleam.toml"],
    command: ["gleam", "lsp"],
  },
];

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
  if (lower.endsWith(".php")) {
    return "php";
  }
  if (lower.endsWith(".svelte")) {
    return "svelte";
  }
  if (lower.endsWith(".dart")) {
    return "dart";
  }
  if (/\.(tf|tfvars)$/.test(lower)) {
    return "terraform";
  }
  if (lower.endsWith(".gleam")) {
    return "gleam";
  }
  return "plaintext";
}
