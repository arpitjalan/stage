---
title: Install
description: Get the stage binary onto your machine.
---

:::caution[Placeholder]
The installer and its domain aren't live yet. Until they are, build from source —
see [Run from source](#run-from-source) at the bottom of this page.
:::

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

## Run from source

Requires [Bun](https://bun.sh) and git.

```bash
git clone https://github.com/nikok6/stage
cd stage
bun install --cwd apps/tui
bun start                  # inside any git repository
```

## First run

Run `stage` inside any git repository. It must be a git repository — stage has
nothing to show outside one.

```bash
cd ~/code/my-project
stage
```

*Outline note:* this section will also cover the lazygit config import offered on
a first run, and the command-line flags (`--theme`, `--version`, `--import`).

## Next steps

- [Your first review](/start/first-review/) — the five-minute tour
- [Panels, modes and contexts](/start/panels-modes-contexts/) — the mental model
