---
title: Navigating code
description: Go-to-definition, references and hover, inside the diff.
---

*Outline — section notes below, no prose yet.*

<figure class="flow-video">
  <video src="/flows/codenav.mp4" controls muted loop playsinline preload="metadata"></video>
  <figcaption>Go-to-definition across files, and hover at the destination.</figcaption>
</figure>

## Why this is here

*What this says:* reviewing code you didn't write means constantly asking "what
is that". Answering it in another window loses the review; answering it in place
keeps it.

## Placing the cursor

*What this says:* `w`/`W` step forward and back through identifiers in the
current view. Read views only — the staging editor says so rather than failing
silently.

## Jumping

*What this says:* `g` go to definition, `r` find references, `s` jump to a symbol
by name, `K` hover. `shift+tab` pops the jump stack, `tab` goes forward again.

## Which languages work

*What this says:* the built-in server table (TypeScript, Rust, Go, Python,
clangd, Zig, Lua, Bash, Ruby, Swift, Deno), discovered on `PATH`. No server
installed for a language means no navigation for it, and nothing breaks.

## The trust prompt

*What this says:* some servers execute repository code to answer a query
(rust-analyzer, sourcekit-lsp). stage asks before starting one, once per
repository, and remembers the answer under your cache directory. What that
implies for a repo you didn't write.

## Turning it off, or pointing it elsewhere

*What this says:* the Code nav toggle on the settings options tab, the `lsp`
config section for per-server overrides and custom argv, and `STAGE_NO_LSP`.
Cross-link to [Configuration](/configure/configuration/).
