---
title: Panels, modes and contexts
description: The mental model behind every key stage binds.
---

stage binds 354 keys. You do not learn them, because the same few keys mean the
right thing wherever you are. This page explains how that works.

## The layout

A sidebar of panels on the left, one main pane on the right, and a footer that
lists the keys you can press now.

| Key | Panel |
| --- | --- |
| `1` | Status |
| `2` | Files |
| `3` | Branches |
| `4` | Commits |
| `5` | Stash |
| `6` | Explorer |

Three of those hold more than one panel. Press `]` and `[` to move between them:

| Slot | Panels |
| --- | --- |
| Files | Files, Worktrees, Submodules |
| Branches | Local branches, Remotes, Tags |
| Commits | Commits, Reflog |

## The panel and the pane

Focus is in a panel or in the main pane. The main pane shows whatever the panel
has under its cursor.

| Key | Action |
| --- | --- |
| `0` | Move into the main pane |
| `esc` | Go back to the panel |
| `h` / `l` | Move to the previous or next panel |
| `tab` | Cycle the panels |
| `J` / `K` | Scroll the main pane without leaving the panel |

`J` and `K` are the ones to learn. Reading a long diff while keeping the file
list under your cursor is most of what reviewing is.

## Contexts

A context is a layer of keys. stage keeps a list of them, most specific first,
and a keypress goes to the first layer that binds it.

That is why `d` discards a file in the files panel and discards lines in the
staging editor. They are two bindings in two contexts, not one binding that asks
where it is.

There are 29 contexts. Press `?` for the ones you are in.

## Modes take the keyboard

Some contexts take the whole screen and almost the whole keyboard:

| Mode | Reached by |
| --- | --- |
| Staging editor | `enter` on a file |
| Resolve | `enter` on a conflicted file |
| Rebase plan | `i` on a commit |
| Patch builder | `enter` on a commit, then `ctrl+p` |
| Review list | `#` |
| Command log | `@` |

The staging editor is the strictest of them. While it is open, almost nothing
global reaches through. Its own `j`, `d` and `space` collide with the panel
verbs underneath, so the panel verbs are gone.

One exception exists: while an operation is paused, `m` still opens the
continue and abort menu. The staging editor is exactly where a conflict gets
resolved, so the key that finishes the operation has to survive.

## Inputs take the keyboard too

Press `/` in a panel and the filter takes every printable key. The panel keys
are gone while you type, so a `c` types a letter instead of opening the commit
editor.

Press `esc` to leave the input. The filter stays until you clear it.

:::note
Every panel command then works on the narrowed list. If you filter the commits
panel and press a key, the key acts on the commits you can see.
:::

## The footer never lies

The footer, the `?` modal and the dispatcher read one table. A key cannot do one
thing and be advertised as another.

This holds after you rebind. stage drops the written hint for a binding you
override, so the footer shows your key instead of the default it no longer uses.
Read [Keybindings](/configure/keybindings/).
