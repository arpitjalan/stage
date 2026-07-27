---
title: Getting started
description: Install stage and stage your first hunk.
---

`stage` is a modern git TUI built for the agentic-coding era — read every change
like a code review and stage exactly the lines you accept, in the terminal your
agent works in.

## Install

```bash
# placeholder domain — not registered yet
curl -fsSL https://stage.dev/install.sh | sh
```

The installer detects your platform, downloads the matching binary from
[GitHub Releases](https://github.com/nikok6/stage/releases), verifies its
SHA-256 against the release's `checksums.txt`, and installs to `~/.local/bin`,
adding that directory to your `PATH` if it is missing. It never uses `sudo`.

Pass options after `--`:

```bash
curl -fsSL https://stage.dev/install.sh | sh -s -- --dir ~/bin
curl -fsSL https://stage.dev/install.sh | sh -s -- --version v0.2.0
curl -fsSL https://stage.dev/install.sh | sh -s -- --uninstall
```

| Option | Effect |
| --- | --- |
| `--version <tag>` | Install a specific release instead of the latest |
| `--dir <path>` | Install somewhere other than `~/.local/bin` |
| `--no-modify-path` | Never touch a shell profile; print the `export` line instead |
| `--force` | Reinstall even when that version is already present |
| `--uninstall` | Remove the binary (settings under `~/.config/stage` are kept) |

Prefer to read before you pipe to a shell? Download it first:

```bash
curl -fsSL -O https://stage.dev/install.sh
less install.sh && sh install.sh
```

:::note
Linux release binaries are built against **glibc**. On a musl system such as
Alpine the installer stops and tells you to build from source.
:::

## First run

Run `stage` inside any git repository:

```bash title="~/code/my-project"
stage
```

Use `j`/`k` to move, `space` to stage a hunk, and `c` to commit.

## Next steps

- [Staging by line](/guides/staging/)
