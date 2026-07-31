---
title: Navigating with LSP
description: Go to a definition, read a signature, and come back — inside the diff.
---

You read code that you did not write. The question "what is this function" comes
up on almost every line. stage answers it in the pane you are already reading,
with a language server.

<figure class="flow-video">
  <video src="/flows/codenav.mp4" poster="/flows/codenav.jpg" controls muted loop playsinline preload="metadata"></video>
  <figcaption>From an import in one file to its definition in another, and back.</figcaption>
</figure>

## Move the cursor to an identifier

Press `0` to focus the main pane. Then press `w` to move the cursor to the next
identifier. Press `W` to move it back to the previous identifier.

The cursor moves between identifiers, not between characters. This works in read
views only. In the staging editor, `w` shows a notice instead.

## Jump

| Keys | Action |
| --- | --- |
| `g` | Go to the definition |
| `r` | Find the references |
| `s` | Jump to a symbol by name |
| `K` | Show the signature |
| `shift+tab` | Go back |
| `tab` | Go forward again |

`g` opens the file that holds the definition. `shift+tab` returns you to the
line you came from. stage keeps a stack of these positions, so you can jump
several times and walk back through all of them.

The signature from `K` appears under the diff, above the footer.

## Languages

stage looks for these language servers on your `PATH`:

| Language | Server |
| --- | --- |
| TypeScript, JavaScript | `typescript-language-server` |
| Deno | `deno` |
| Rust | `rust-analyzer` |
| Go | `gopls` |
| Python | `pyright-langserver` |
| C, C++ | `clangd` |
| Zig | `zls` |
| Lua | `lua-language-server` |
| Bash | `bash-language-server` |
| Ruby | `ruby-lsp` |
| Swift | `sourcekit-lsp` |

A language with no server gives no navigation. Nothing else changes, and stage
starts normally.

## The trust prompt

Two servers run code from the repository to answer a query: `rust-analyzer` and
`sourcekit-lsp`. A build script is code, and these servers run it.

CAUTION: Do not trust a repository that you did not read. The language server
runs the build scripts of that repository on your machine.

stage asks before it starts one of these two servers. stage remembers the answer
for that repository, so the prompt appears one time. The answer goes to
`<cache>/stage/trust/`, where `<cache>` is `XDG_CACHE_HOME` or `~/.cache`.

The other nine servers do not run repository code. They start without a prompt.

## Turn it off

| Method | Effect |
| --- | --- |
| Code nav, on the settings options tab | Turns the feature off |
| `codeNav: false` in the configuration | Turns the feature off |
| `lsp: false` in the configuration | Turns the feature off, and keeps your server map |
| `STAGE_NO_LSP=1` | Turns the feature off for one run |

You can also turn off one server, or give a server a different command. Read
[Configuration](/configure/configuration/) for the `lsp` section.
